"""Collections and the example APIs as the Management API presents them (/api/v1/collections, /api/v1/examples -
BACKLOG #72).

A collection is a name a saved query is filed under (moving a query is a change to the query - PATCH
/api/v1/queries/{name}); what lives here is the view across all of them, with who can reach each, plus renaming one
and its Postman export. The example APIs are a marked set of connection, queries, roles and keys that can be installed
and removed as a unit. Every change is audited exactly as the legacy routes audit theirs.
"""
from .. import adminroles, apikeys, bundle, collection_admin, db, examples, postman, scope, store
from ..errors import ApiError


def listing():
    """Every collection by name - its queries and the keys and roles whose grants reach it - and the queries in none."""
    described = collection_admin.describe()
    return {'items': [{'name': name, **entry} for name, entry in described['collections'].items()],
            'uncollected': described['uncollected']}


def _valid(name, what):
    try:
        store.validate_collection_name(name)
    except ApiError as error:
        raise ApiError(f'{what}: {error.message}', code='invalid_name') from error


def rename(old, data, actor, permission=None):
    """Rename `old` to `data['name']`; into an existing collection only with `merge: true` (which also finishes a
    rename that was interrupted). Never narrows anyone's access part-way - see collection_admin.rename_collection()."""
    if not isinstance(data, dict):
        raise ApiError('The request body must be a JSON object', code='invalid_body')
    unknown = sorted(set(data) - {'name', 'merge'})
    if unknown:
        raise ApiError(f"Unknown field(s): {', '.join(unknown)}", code='unknown_field')
    new, merge = data.get('name'), data.get('merge', False)
    if not isinstance(merge, bool):
        raise ApiError('merge must be true or false', code='invalid_body')
    _valid(old, 'Collection')
    _valid(new, 'New name')
    known = collection_admin.describe()['collections']
    if old not in known:
        raise ApiError(f"Collection '{old}' not found", 404, code='collection_not_found')
    if old == new:
        raise ApiError('The new name is the same as the current one', code='invalid_name')
    if new in known and not merge:
        raise ApiError(f"Collection '{new}' already exists - pass merge: true to merge '{old}' into it (which also "
                       'finishes a rename that was interrupted part-way)', 409, code='collection_exists')
    if permission is not None:
        adminroles.require_to_widen_access(permission, collection_admin.rename_access_gain(old, new),
                                           f"Merging '{old}' into '{new}'")
    result = collection_admin.rename_collection(old, new, merge=merge)
    store.record_audit(actor, 'rename_collection', old, {'to': new, **result})
    return {'name': new, 'moved': result}


IMPORT_FIELDS = {'bundle', 'on_conflict', 'collection', 'dry_run'}


def _access_gained(collection, entries):
    """The keys and roles that would reach a query they don't reach now: those granted ``collection``, when the import
    files a query there that isn't in it yet - a new one, or a new version of one in no collection."""
    files_in = any(outcome == 'created' or (outcome == 'new_version' and current != collection)
                   for _, _, outcome, current in entries)
    granted = apikeys.collection_grants().get(collection, {}) if files_in else {}
    return {'keys': sorted(granted.get('keys', [])), 'roles': sorted(granted.get('roles', []))}


def import_collection(data, actor, permission=None):
    """A collection bundle (``queryapigate collection export``) into this workspace - what ``queryapigate collection
    import`` does, over the API. ``dry_run`` answers what would happen, query by query, and never refuses a conflict:
    it reports it, so the Console can show it before anything is written. Without it, the bundle is checked whole
    first and either every query is written or none is (409 ``query_exists`` on a conflict). Filing new queries in a
    collection that keys or roles are granted gives them reach they didn't have, so that takes ``access.write``, as
    moving a query in or merging collections does."""
    if not isinstance(data, dict):
        raise ApiError('The request body must be a JSON object', code='invalid_body')
    unknown = sorted(set(data) - IMPORT_FIELDS)
    if unknown:
        raise ApiError(f"Unknown field(s): {', '.join(unknown)}", code='unknown_field')
    if 'bundle' not in data:
        raise ApiError('bundle is required: the JSON `queryapigate collection export` writes', code='invalid_body')
    on_conflict, dry_run = data.get('on_conflict', 'fail'), data.get('dry_run', False)
    override = data.get('collection')
    if not isinstance(dry_run, bool):
        raise ApiError('dry_run must be true or false', code='invalid_body')
    if override is not None and not isinstance(override, str):
        raise ApiError("collection must be a collection's name, or null for the bundle's own", code='invalid_body')
    if not isinstance(on_conflict, str):
        raise ApiError(f"on_conflict must be one of: {', '.join(bundle.POLICIES)}", code='invalid_body')
    collection, entries, missing = bundle.plan(data['bundle'], on_conflict, override or None)
    gained = _access_gained(collection, entries)
    result = {
        'collection': collection, 'on_conflict': on_conflict, 'dry_run': dry_run,
        'queries': [{'name': name, 'outcome': outcome, 'current_collection': current,
                     'connection_name': fields.get('connection_name'), 'description': fields.get('description'),
                     'connection_missing': bool(fields.get('connection_name')
                                                and fields['connection_name'] in missing)}
                    for name, fields, outcome, current in entries],
        'missing_connections': missing,
        'gaining_access': gained,
    }
    if dry_run:
        return result

    def check_access(_collection, _entries):
        if permission is not None:
            adminroles.require_to_widen_access(permission, gained, f"Importing into collection '{collection}'")

    done = bundle.import_bundle(data['bundle'], on_conflict, override or None, actor=actor,
                                before_writing=check_access)
    from .. import plancheck  # what it published, its plans checked: the load test's import had them all to see
    result['plan_checks'], result['plan_checks_complete'] = plancheck.for_import(done['created'] + done['new_versions'])
    store.record_audit(actor, 'import_collection', collection,
                       {'created': len(done['created']), 'new_versions': len(done['new_versions']),
                        'skipped': len(done['skipped']), 'on_conflict': on_conflict,
                        'keys_gaining_access': gained['keys'], 'roles_gaining_access': gained['roles']})
    return result


def postman_export(name, base_url):
    _valid(name, 'Collection')
    if name not in collection_admin.describe()['collections']:
        raise ApiError(f"Collection '{name}' not found", 404, code='collection_not_found')
    return postman.build_collection(name, base_url)


def examples_status():
    return examples.status()


def load_examples(actor, scenarios=None):
    """Install the examples (idempotent; completes an interrupted load). The example keys' secrets and the example
    workspace's members' admin tokens are in the result, shown this once. In `default` from whichever workspace it is
    asked (examples.py), audited there too. `scenarios`: only these (examples.scenario_names()), None for all."""
    with scope.using(db.DEFAULT_WORKSPACE):
        return _load_examples(actor, scenarios)


def _load_examples(actor, scenarios):
    try:
        added = examples.load(scenarios=scenarios)
    except ApiError as error:
        if error.status == 409:
            raise ApiError(error.message, 409, code='examples_conflict') from error
        raise
    if examples.added_anything(added):
        store.record_audit(actor, 'load_examples', 'examples', examples.redact_for_audit(added))
    return {'added': {'connection': added['connection'], 'queries': added['queries'], 'roles': added['roles'],
                      'keys': sorted(added['key_secrets']), 'workspace': added['workspace']},
            'key_secrets': added['key_secrets'], 'admin_tokens': added['admin_tokens'], 'status': examples.status()}


def unload_examples(actor):
    """Remove exactly what is marked as an example. `keys_still_granted`: other keys granted an example collection,
    whose grant is now inert. In `default`, audited there, as load_examples()."""
    with scope.using(db.DEFAULT_WORKSPACE):
        return _unload_examples(actor)


def _unload_examples(actor):
    removed = examples.unload()
    if examples.removed_anything(removed):
        store.record_audit(actor, 'unload_examples', 'examples', removed)
    return {'removed': {k: removed[k] for k in ('connection', 'queries', 'roles', 'keys', 'workspace')},
            'workspace_kept': removed['workspace_kept'], 'keys_still_granted': removed['keys_still_granted'],
            'status': examples.status()}
