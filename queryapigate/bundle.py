"""Collection bundles: a collection's queries as one portable JSON document (``queryapigate collection export``)
and back into a home folder (``... import``) - for moving a set of queries between environments or sharing
them. A bundle carries *definitions only*: the latest version of each query's SQL, description, tags, declared
parameters, default connection name and cache TTL - and its query-level mask and MCP exposure, which a query would
otherwise arrive without, unmasked and listed over MCP. Never execution history, API keys, roles or connection
details (a connection is referenced by name and must exist where the bundle is imported).

**Format version 2** (rc1, B14) writes each query as the Management API and a configuration file name its fields -
`sql`, `parameters`, `columns` - where version 1 wrote the stored names `sql_query`, `query_parameters`,
`column_descriptions`. An export is version 2; an import reads either.

Import is held to exactly the rules saving a query is - every entry goes through
``definitions.validate_definition()`` - and is all-or-nothing up to the point of writing: the whole bundle is
validated and checked for conflicts first, so a problem in the tenth query stops the import before the first is
written. The writes themselves are one atomic file each; if the process dies part-way, re-running with
``--on-conflict skip`` completes it, since the queries already written are left alone.
"""
from . import definitions, store
from .errors import ApiError

FORMAT = 'queryapigate-collection'
FORMAT_VERSION = 2
READS = (1, 2)
POLICIES = ('fail', 'skip', 'new-version')
# Everything an entry may carry - in version 2, a configuration file's query (configcode._QUERY_FIELDS) less its
# collection, which is the bundle's. Anything else is an error rather than silently dropped: a field the importer
# ignores is a field whose loss nobody notices.
# Version 1's, the stored names:
ENTRY_FIELDS = {'name', 'sql_query', 'query_type', 'mongo_collection', 'mongo_filter', 'mongo_projection',
                'mongo_sort', 'author', 'description', 'tags', 'query_parameters', 'connection_name',
                'cache_ttl', 'column_descriptions', 'agent_writes', 'max_affected_rows', 'mask', 'mcp'}


def _entry_fields_v2():
    from . import configcode
    return configcode._QUERY_FIELDS - {'collection'}


def export_bundle(collection):
    from . import configcode
    store.validate_collection_name(collection)
    queries = []
    for name, _, _, member_of in store.live_versions():
        if member_of != collection:
            continue
        content = store.load_versions(store.resolve_saved_file(name))
        queries.append({k: v for k, v in configcode._query_entry(name, content).items() if k != 'collection'})
    if not queries:
        raise ApiError(f"Collection '{collection}' not found or empty", 404, code='collection_not_found')
    return {'format': FORMAT, 'format_version': FORMAT_VERSION, 'collection': collection, 'exported_at': store.now(),
            'queries': queries}


def _parse(bundle, collection_override):
    """Validate a decoded bundle; return (collection, [(name, fields)])."""
    if not isinstance(bundle, dict) or bundle.get('format') != FORMAT:
        raise ApiError(f"Not a QueryAPIGate collection bundle (expected format '{FORMAT}')", code='invalid_bundle')
    version = bundle.get('format_version')
    if version not in READS or isinstance(version, bool):
        raise ApiError(f"Unsupported bundle format_version {version!r} (this version reads 1 and 2)",
                       code='invalid_bundle')
    allowed = ENTRY_FIELDS if version == 1 else _entry_fields_v2()
    collection = collection_override or bundle.get('collection')
    store.validate_collection_name(collection)
    entries = bundle.get('queries')
    if not isinstance(entries, list) or not entries:
        raise ApiError('The bundle has no queries', code='invalid_bundle')
    parsed, seen = [], set()
    for position, entry in enumerate(entries, 1):
        if not isinstance(entry, dict) or not isinstance(entry.get('name'), str):
            raise ApiError(f'Query #{position} has no name', code='invalid_bundle')
        name = entry['name']
        try:
            extra = sorted(set(entry) - allowed)
            if extra:
                raise ApiError(f"unexpected field(s): {', '.join(extra)}", code='invalid_bundle')
            store.saved_path_for_name(name)
            if name in seen:
                raise ApiError('listed more than once in the bundle', code='invalid_bundle')
            if version == 1:
                body = {**{k: v for k, v in entry.items() if k != 'name'}, 'filename': name}
            else:  # the Management API's names, read as it reads them
                from .services import queries as query_service
                body = query_service._legacy_body({**entry, 'author': entry.get('author') or 'import'}, name, 'cli')
            fields, _ = definitions.validate_definition(body)
        except ApiError as error:
            raise ApiError(f"Query '{name}': {error.message}", error.status, code=error.code) from None
        seen.add(name)
        parsed.append((name, fields))
    return collection, parsed


def _existing_collection(name):
    """(exists, its collection) for a saved query."""
    try:
        path = store.resolve_saved_file(name)
    except ApiError:
        return False, None
    return True, store.read_collection(store.load_versions(path))


def plan(bundle, on_conflict='fail', collection_override=None):
    """What importing ``bundle`` would do, query by query, without writing or refusing anything: ``(collection,
    entries, missing_connections)``, each entry ``(name, fields, outcome, current_collection)`` with outcome one of
    ``created``, ``new_version``, ``skipped`` or ``conflict`` - what the Console's preview shows before an import."""
    if on_conflict not in POLICIES:
        raise ApiError(f"on_conflict must be one of: {', '.join(POLICIES)}", code='invalid_body')
    collection, parsed = _parse(bundle, collection_override)
    entries = []
    for name, fields in parsed:
        exists, current = _existing_collection(name)
        if not exists:
            outcome = 'created'
        elif on_conflict == 'skip':
            outcome = 'skipped'
        elif on_conflict == 'new-version' and current in (None, collection):
            outcome = 'new_version'
        else:
            outcome = 'conflict'
        entries.append((name, fields, outcome, current))
    known = store.read_connections()
    missing = sorted({f['connection_name'] for _, f, outcome, _ in entries
                      if outcome in ('created', 'new_version') and f.get('connection_name')
                      and f['connection_name'] not in known})
    return collection, entries, missing


def import_bundle(bundle, on_conflict='fail', collection_override=None, dry_run=False, example=False, audit=True,
                  actor='cli', before_writing=None):
    """Import ``bundle``; returns ``{'collection', 'created', 'new_versions', 'skipped', 'missing_connections'}``
    (names / connection names). Nothing is written if anything is wrong or, with ``on_conflict='fail'``,
    anything already exists. ``new-version`` never moves a query out of a different collection - that would
    silently change which keys can reach it - so that is a conflict too. ``before_writing(collection, entries)``, when
    given, is called once everything has been checked and before the first write - the API's access check."""
    collection, entries, missing = plan(bundle, on_conflict, collection_override)
    blocked = [name if current is None or on_conflict == 'fail' else f"{name} (in collection '{current}')"
               for name, _, outcome, current in entries if outcome == 'conflict']
    if blocked:
        hint = ('use --on-conflict skip to leave existing queries alone, or new-version to add a version'
                if on_conflict == 'fail' else 'move it out of that collection first, or use --on-conflict skip')
        raise ApiError(f"Nothing imported. Already exists: {', '.join(blocked)} - {hint}", 409, code='query_exists')
    writes = [(name, fields) for name, fields, outcome, _ in entries if outcome in ('created', 'new_version')]
    if before_writing is not None:
        before_writing(collection, entries)
    if not dry_run:
        for name, fields in writes:
            _, version = store.save_version(name, fields, collection, example=example)
            if audit:  # examples.load() records one summary entry instead of one per query
                store.record_audit(actor, 'save_query', name,
                                   {'version': version, 'connection_name': fields.get('connection_name'),
                                    'author': fields['author'], 'collection': collection, 'source': 'import'})
    return {'collection': collection,
            'created': [n for n, _, outcome, _ in entries if outcome == 'created'],
            'new_versions': [n for n, _, outcome, _ in entries if outcome == 'new_version'],
            'skipped': [n for n, _, outcome, _ in entries if outcome == 'skipped'], 'missing_connections': missing}


def summary_lines(result, dry_run):
    verb = 'Would import' if dry_run else 'Imported'
    lines = [f"{verb} into collection '{result['collection']}': {len(result['created'])} new, "
             f"{len(result['new_versions'])} new version(s), {len(result['skipped'])} skipped"]
    if result['skipped']:
        lines.append('  skipped (already exist): ' + ', '.join(result['skipped']))
    if result['missing_connections']:
        lines.append('  warning - connections not defined here (queries referencing them will fail until they '
                     'are): ' + ', '.join(result['missing_connections']))
    return lines


