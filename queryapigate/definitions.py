"""Validation of a saved-query definition - shared by everything that creates one (``POST /api/v1/queries``
and ``queryapigate collection import``), so a query is held to the same rules however it arrives."""
from . import config, masking, mongotools, sqltools, steps, store, toolnames
from . import params as param_rules
from .errors import ApiError

NO_COLLECTION_GIVEN = store._UNSET  # the request said nothing about a collection: leave the query's as it is


def as_object(value, label):
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ApiError(f'{label} must be a JSON object', code='invalid_body')
    return value


def deeper_than(value, depth):
    """Whether lists and objects are nested more than ``depth`` deep in ``value`` - walked level by level, so the
    answer itself doesn't recurse. A value met twice (a YAML alias) is walked once a level."""
    level = [value]
    for _ in range(depth):
        below = {}
        for item in level:
            for child in item.values() if isinstance(item, dict) else item if isinstance(item, list) else ():
                if isinstance(child, (dict, list)):
                    below[id(child)] = child
        if not below:
            return False
        level = list(below.values())
    return True


def validate_cache_ttl(cache_ttl):
    """The one rule a cache_ttl must follow, however it arrives - saving a new version here, or editing an
    existing version's in place via PATCH /api/v1/queries/<name>/versions/<n> (v1.py)."""
    if cache_ttl is not None and (not isinstance(cache_ttl, int) or isinstance(cache_ttl, bool) or cache_ttl < 0):
        raise ApiError('cache_ttl must be a non-negative integer number of seconds', code='invalid_body')


MAX_COLUMN_DESCRIPTIONS = 500
MAX_QUERY_CONCURRENT = 1000  # as a key's max_concurrent (apikeys.LIMIT_RANGES)

# Write tools over MCP (ADR 0008): which saved queries an agent may write through, and on what.
AGENT_WRITE_MODES = ('approval', 'insert')    # every call approved by a person / inserts only, without one
AGENT_WRITE_STATEMENTS = ('insert', 'update', 'delete')
AGENT_WRITE_DIALECTS = ('postgres', 'mysql', 'sqlite', 'duckdb')  # a transaction, and the rows a statement changed
MAX_AGENT_AFFECTED_ROWS = 100_000


def validate_agent_writes(data, query_type, query_steps=None):
    """`agent_writes` and `max_affected_rows` as stored, or {} - refused unless the query is one statement that only
    changes data (INSERT, UPDATE or DELETE; INSERT alone for "insert"), on a connection type that can run it in a
    transaction and say how many rows it changed. Never DDL, whatever a grant would allow over REST."""
    mode, ceiling = data.get('agent_writes'), data.get('max_affected_rows')
    if mode is None:
        if ceiling is not None:
            raise ApiError('max_affected_rows is for agent-writable queries - set agent_writes too',
                           code='invalid_body')
        return {}
    if mode not in AGENT_WRITE_MODES:
        raise ApiError(f"agent_writes must be one of: {', '.join(AGENT_WRITE_MODES)}", code='invalid_body')
    if query_type != 'sql':
        raise ApiError('Only SQL saved queries can be agent-writable', code='invalid_body')
    if query_steps is not None:
        return _validate_agent_steps(data, mode, ceiling, query_steps)
    connection = store.read_connections().get(data.get('connection_name') or '')
    read_as = sqltools.read_as(connection)
    sql = data['sql_query'].strip().rstrip(';').strip()
    if ';' in sqltools._literals_re(read_as.get('dialect')).sub(' ', sql):
        raise ApiError('An agent-writable query is a single statement', code='invalid_body')
    keyword = sqltools.first_keyword(sql, read_as.get('dialect'))
    allowed = ('insert',) if mode == 'insert' else AGENT_WRITE_STATEMENTS
    if keyword not in allowed or sqltools.write_operations(sql, **read_as) != {keyword}:
        what = 'an INSERT' if mode == 'insert' else 'an INSERT, UPDATE or DELETE'
        raise ApiError(f'An agent-writable query{" in insert mode" if mode == "insert" else ""} must be {what} - one '
                       'statement that changes data and nothing else', code='invalid_body')
    if ceiling is None:
        ceiling = 1
    if not isinstance(ceiling, int) or isinstance(ceiling, bool) or not 1 <= ceiling <= MAX_AGENT_AFFECTED_ROWS:
        raise ApiError(f'max_affected_rows must be a whole number from 1 to {MAX_AGENT_AFFECTED_ROWS}',
                       code='invalid_body')
    if connection is not None and connection.get('db') not in AGENT_WRITE_DIALECTS:
        raise ApiError(f"Agents can't write on '{connection.get('db')}' connections - only "
                       f"{', '.join(AGENT_WRITE_DIALECTS)}", code='invalid_body')
    return {'agent_writes': mode, 'max_affected_rows': ceiling}


def _validate_agent_steps(data, mode, ceiling, query_steps):
    """agent_writes on a query with steps (ADR 0040): each step that writes is an INSERT, UPDATE or DELETE (an INSERT
    alone for "insert") and nothing else; at least one writes. Each writing step is held to its own max_affected_rows
    - when it has none, to 1, or to its list's max_items for a for_each step (steps.with_agent_ceilings())."""
    if ceiling is not None:
        raise ApiError('With steps, max_affected_rows is set on each step, not on the query', code='invalid_body')
    connection = store.read_connections().get(data.get('connection_name') or '')
    if connection is not None and connection.get('db') not in AGENT_WRITE_DIALECTS:
        raise ApiError(f"Agents can't write on '{connection.get('db')}' connections - only "
                       f"{', '.join(AGENT_WRITE_DIALECTS)}", code='invalid_body')
    allowed = ('insert',) if mode == 'insert' else AGENT_WRITE_STATEMENTS
    dialect = (connection or {}).get('db')
    writing = [step for step in query_steps if steps.writes(step, dialect)]
    if not writing:
        raise ApiError('agent_writes is for a query that writes - none of these steps does', code='invalid_body')
    for step in writing:
        sql = steps.flatten(step['sql'], dialect).strip().rstrip(';').strip()
        keyword = sqltools.first_keyword(sql, dialect)
        if keyword not in allowed or sqltools.write_operations(sql, dialect) != {keyword}:
            what, where = ('an INSERT', ' in insert mode') if mode == 'insert' else ('an INSERT, UPDATE or DELETE', '')
            raise ApiError(f"Step '{step['name']}' of an agent-writable query{where} must read, or be {what} and "
                           'nothing else', code='invalid_body')
    return {'agent_writes': mode}


def validate_column_descriptions(value):
    """What a saved query's result columns mean (BACKLOG #86), {"column": "description"} - served to agents in its MCP
    tool's output schema."""
    value = as_object(value, 'columns')
    if len(value) > MAX_COLUMN_DESCRIPTIONS:
        raise ApiError(f'At most {MAX_COLUMN_DESCRIPTIONS} column descriptions', code='invalid_body')
    out = {}
    for column, text in value.items():
        if not column or len(column) > 128 or not isinstance(text, str) or len(text) > 2000:
            raise ApiError('columns maps each result column (up to 128 characters) to its description (text, up to '
                           '2000 characters)', code='invalid_body')
        if text.strip():
            out[column] = text.strip()
    return out


def validate_query_limits(data):
    """A saved query's own limits (limits.QueryLimits), for every caller: `max_concurrent` runs at once, a
    `rate_limit` in the keys' grammar and its `rate_limit_burst`. Returns only those set - a query without them is
    stored as it always was."""
    out = {}
    maximum = data.get('max_concurrent')
    if maximum is not None:
        if isinstance(maximum, bool) or not isinstance(maximum, int) or not 1 <= maximum <= MAX_QUERY_CONCURRENT:
            raise ApiError(f'max_concurrent must be a whole number from 1 to {MAX_QUERY_CONCURRENT}, or null for none',
                           code='invalid_body')
        out['max_concurrent'] = maximum
    rate, burst = data.get('rate_limit'), data.get('rate_limit_burst')
    parsed = None
    if rate is not None:
        if not isinstance(rate, str):
            raise ApiError("rate_limit must be a string like '100/minute', or null for none", code='invalid_body')
        try:
            parsed = config.parse_rate_limit(rate, label='rate_limit')
        except ValueError as error:
            raise ApiError(str(error), code='invalid_body') from None
        out['rate_limit'] = rate
    try:
        config.check_burst(burst, parsed, 'rate_limit_burst')
    except ValueError as error:
        raise ApiError(str(error), code='invalid_body') from None
    if burst is not None:
        out['rate_limit_burst'] = burst
    return out


def validate_definition(data):
    """Check ``data`` (a decoded request body or bundle entry) and return ``(fields, collection)``: the fields
    to store on the new version, and the collection to file the query under - ``NO_COLLECTION_GIVEN`` when
    ``data`` has no ``collection`` key, None to remove it from any, or a valid collection name.

    ``query_type`` (default ``'sql'``) picks which shape the query itself takes: ``sql_query`` (a SQL
    string) or, for a Mongo find query, ``mongo_collection`` + ``mongo_filter`` (a JSON filter document,
    optionally ``mongo_projection``/``mongo_sort``) - see mongotools.py and BACKLOG #36. Everything else
    (author/description/tags/query_parameters/connection_name/cache_ttl/collection) is shared between the
    two, unchanged either way.
    """
    query_type = data.get('query_type', 'sql')
    if query_type not in ('sql', 'mongo'):
        raise ApiError("query_type must be 'sql' or 'mongo'", code='invalid_body')
    # Steps (ADR 0040, steps.py): statements run in one transaction, in place of one sql_query
    has_steps = data.get('steps') is not None
    if has_steps:
        _check_steps_allowed(data, query_type)
    required = [('author', 'Author'), ('description', 'Description'), ('filename', 'Filename')]
    if not has_steps:
        required.append(('sql_query', 'SQL query') if query_type == 'sql'
                        else ('mongo_collection', 'Mongo collection'))
    for field, label in required:
        if not data.get(field) or not isinstance(data[field], str):
            raise ApiError(f'{label} is missing', code='invalid_body')
    tags = data.get('tags', [])
    if not isinstance(tags, (list, str)):
        raise ApiError('tags must be a string or a list', code='invalid_body')
    query_parameters = as_object(data.get('query_parameters'), 'query_parameters')
    param_rules.parse_definitions(query_parameters)
    if query_type == 'mongo' and any(spec.get('embed')
                                     for spec in param_rules.read_definitions(query_parameters).values()):
        raise ApiError('embed is not supported on a Mongo query (it needs a pgvector SQL search)',
                       code='invalid_body')
    declared = param_rules.read_definitions(query_parameters)
    if has_steps:
        if any(spec.get('embed') for spec in declared.values()):
            raise ApiError('embed is not supported in steps yet', code='invalid_body')
        query_steps, result = steps.validate(data, query_parameters, _steps_dialect(data['connection_name']))
        used = set(steps.used_parameters(query_steps))
    else:
        objects = sorted(name for name, spec in declared.items() if param_rules.is_object_list(spec))
        if objects:
            raise ApiError(f"{', '.join(objects)}: a list of objects is for a step's for_each (steps, ADR 0040)",
                           code='invalid_body')
        if query_type == 'mongo':
            mongo_filter = mongotools.validate_filter(as_object(data.get('mongo_filter'), 'mongo_filter'))
            used = set(mongotools.placeholder_names(mongo_filter))
        else:
            used = set(sqltools.placeholder_names(data['sql_query']))
    toolnames.check_parameters({*query_parameters, *used})
    unused = sorted(set(query_parameters) - used)
    if unused:
        where = 'the filter' if query_type == 'mongo' else 'the steps' if has_steps else 'sql_query'
        raise ApiError(f"query_parameters declares {', '.join(unused)}, which {where} does not use "
                       '(write :name in it, or remove the declaration)', code='invalid_body')
    connection_name = data.get('connection_name')
    if connection_name is not None and not isinstance(connection_name, str):
        raise ApiError('connection_name must be a string', code='invalid_body')
    cache_ttl = data.get('cache_ttl')
    validate_cache_ttl(cache_ttl)
    column_descriptions = validate_column_descriptions(data.get('column_descriptions'))
    agent_writes = validate_agent_writes(data, query_type, query_steps if has_steps else None)
    query_limits = validate_query_limits(data)
    from . import keyset, lifecycle, resultcolumns
    on_its_way_out = lifecycle.validate(data)
    keys = None
    if data.get('keyset') is not None:  # cursor pagination (keyset.py)
        if query_type == 'mongo':
            raise ApiError('keyset is not supported on a Mongo query', code='invalid_body')
        keys = keyset.normalize(data['keyset'])
        if keyset.PARAMETER in {*query_parameters, *used}:
            raise ApiError(f"A query with a keyset can't have a parameter named {keyset.PARAMETER}: it's the "
                           'next page\'s cursor', code='invalid_body')
        taken = keyset.own_parameter({*query_parameters, *used})
        if taken is not None:
            raise ApiError(f"A query with a keyset can't have a parameter named {taken}: names starting with "
                           f"{keyset._PREFIX} hold the cursor's values", code='invalid_body')
        connection = store.read_connections().get(data.get('connection_name') or '')
        if not sqltools.is_read_only(data['sql_query'], **sqltools.read_as(connection)):
            raise ApiError('keyset pages a query that reads - this one writes', code='invalid_body')
    column_types = resultcolumns.validate_declared(data.get('column_types'))
    # Query-level masking (ADR 0005): rules applied to this query's result for every caller, unioned with any the
    # caller's key has. SQL only - masking traces result columns to their source through the SQL (masking.py).
    mask = masking.validate_rules(data.get('mask'))
    if mask and query_type == 'mongo':
        raise ApiError('mask is not supported on a Mongo query (masking needs SQL column tracing)',
                       code='invalid_body')
    # Whether this query is exposed as an MCP tool (default on). Stored only when off, to keep the shape minimal.
    mcp = data.get('mcp', True)
    if not isinstance(mcp, bool):
        raise ApiError('mcp must be true or false', code='invalid_body')
    # Whether run history keeps each run's parameter values (2026-12-02) - off unless asked, since a value may be
    # personal data (DATA_PROTECTION.md). Stored only when on.
    record_parameters = data.get('record_parameters') or False
    if not isinstance(record_parameters, bool):
        raise ApiError('record_parameters must be true or false', code='invalid_body')
    collection = NO_COLLECTION_GIVEN
    if 'collection' in data:
        collection = data['collection']
        if collection is not None:
            store.validate_collection_name(collection)

    fields = {
        'author': data['author'],
        'description': data['description'],
        'tags': tags,
        'query_parameters': query_parameters,
        **({'connection_name': connection_name} if connection_name else {}),
        **({'cache_ttl': cache_ttl} if cache_ttl else {}),
        **({'column_descriptions': column_descriptions} if column_descriptions else {}),
        **({'column_types': column_types} if column_types else {}),
        **agent_writes,
        **query_limits,
        **on_its_way_out,
        **({'keyset': keys} if keys else {}),
        **({'mask': mask} if mask else {}),
        **({} if mcp else {'mcp': False}),
        **({'record_parameters': True} if record_parameters else {}),
    }
    if query_type == 'mongo':
        # No 'query_type' field at all for a plain SQL query (query_type's own default) - every saved query
        # ever written before this version is missing it too, and every check of it elsewhere
        # (saved.get('query_type') == 'mongo') already treats that absence as "sql", so this keeps a SQL
        # query's stored shape byte-for-byte unchanged, not just behaviourally equivalent.
        fields['query_type'] = 'mongo'
        fields['mongo_collection'] = data['mongo_collection']
        fields['mongo_filter'] = mongo_filter
        for extra in ('mongo_projection', 'mongo_sort'):
            if data.get(extra) is not None:
                fields[extra] = as_object(data.get(extra), extra)
        mongotools.validate_options(fields.get('mongo_projection'), fields.get('mongo_sort'))
    elif has_steps:
        fields['steps'] = query_steps
        if result is not None:
            fields['result'] = result
    else:
        fields['sql_query'] = data['sql_query']
    return fields, collection


def _check_steps_allowed(data, query_type):
    """What a steps version can't be or have (ADR 0040): refused, not quietly ignored."""
    if query_type != 'sql':
        raise ApiError('Steps are SQL: a Mongo query has none', code='invalid_body')
    if data.get('sql_query') is not None:
        raise ApiError('A version has sql or steps, not both', code='invalid_body')
    if not isinstance(data.get('connection_name'), str) or not data['connection_name']:
        raise ApiError('A query with steps needs its connection_name: its steps run on that connection',
                       code='invalid_body')
    for field, why in steps.REFUSED_WITH_STEPS.items():
        if data.get(field) not in (None, 0, {}, []):
            raise ApiError(f'A query with steps can\'t have {field}: {why}', code='invalid_body')


def _steps_dialect(connection_name):
    """The connection's database, to read the steps' SQL as it will - or None when it isn't there to ask (a bundle
    applied before its connections): the steps are checked again on each call."""
    try:
        dialect = store.get_connection(connection_name)['db']
    except ApiError:
        return None
    if dialect not in steps.DIALECTS:
        raise ApiError(f"Steps run on PostgreSQL, MySQL, MariaDB, SQLite, DuckDB, H2 and JDBC connections - "
                       f"'{connection_name}' is {dialect}", code='invalid_body')
    return dialect


def effective_parameters(saved):
    """A saved version's parameters as callers must supply them: every placeholder its query actually uses, in
    the order it uses them, with the declared rules (an undeclared one is plain required text). The one place
    this is derived - the OpenAPI document, the catalogue and the Postman export all describe a query's
    parameters, and must not each work them out separately."""
    declared = param_rules.read_definitions(saved.get('query_parameters'))
    if saved.get('query_type') == 'mongo':
        names = mongotools.placeholder_names(saved.get('mongo_filter') or {})
    elif saved.get('steps'):
        names = steps.used_parameters(saved['steps'])
    else:
        names = sqltools.placeholder_names(saved['sql_query'])
    # A `from_claim` parameter is filled from the caller's sign-in token (app.bind_claims()), never supplied by
    # the caller - so it is no part of what they are told to send.
    return {name: declared.get(name) or param_rules.read_definition({}) for name in names
            if not (declared.get(name) or {}).get('from_claim')}
