"""A saved query's plan, checked (experimental; production-test gap 4): what the database would do with a call, read
from EXPLAIN - never run - and said where it reads a big table whole, sorts one, or leaves an index it could use.

In a load test on a production copy every query that hurt was a plan, invisible until load: a lookup by a column
with no index (16-23 s a call on 9.9M rows), a filter reading 5M rows, a join whose character sets differed so its
index went unused. Each shows in EXPLAIN in a second, before anyone calls the query.

The statement explained is the one a call sends: the saved SQL with the first page's window (sqltools.paginate()),
each parameter bound to its default, else its example, else its first `enum` value, else a value of its type - not
NULL, which a planner can see through (`id = NULL` matches nothing, and nothing is read). A finding is a warning: a
check never stops a query being saved, published or called.

PostgreSQL (EXPLAIN (FORMAT JSON, VERBOSE); a table's size from pg_class.reltuples) and MySQL and MariaDB (EXPLAIN,
one row per table) - the other connection types answer that they aren't checked.
"""
from . import config, store
from .errors import ApiError

ROWS = 10_000  # a table at least this big, read whole, is a finding
TIMEOUT = 10.0  # seconds: EXPLAIN plans, it doesn't run
FIRST_PAGE = 11  # a call's first page, 10 rows, and the one more that says whether there's another
DIALECTS = ('postgres', 'mysql')
_SAMPLES = {'integer': 1, 'number': 1.0, 'string': 'x', 'boolean': True, None: '1'}
# PostgreSQL nodes that pass rows on as they come: a scan under only these stops when the page is full
_STREAMING = {'Limit', 'Result', 'Gather', 'Append', 'Subquery Scan', 'ProjectSet'}


def sample_values(query_parameters, sql):
    """{name: value}: what each parameter is bound to for the check."""
    from . import params, sqltools
    declared = params.read_definitions(query_parameters)
    values = {}
    for name in sqltools.placeholder_names(sql):
        spec = declared.get(name) or params.read_definition({})
        if spec['has_default'] and spec['default'] is not None:
            value = spec['default']
        elif spec['has_example'] and spec['example'] is not None:
            value = spec['example']
        elif spec['type'] == 'array':
            item = spec['enum'][0] if spec['enum'] else _SAMPLES[spec['items']]
            value = (item,)
        elif spec['enum']:
            value = spec['enum'][0]
        else:
            value = _SAMPLES.get(spec['type'], '1')
            if spec['min'] is not None and isinstance(value, (int, float)) and not isinstance(value, bool):
                value = max(value, spec['min'])
        values[name] = value
    return values


def check(data, rows=ROWS):
    """The check of one version's definition `data`: {'dialect', 'checked_at', 'rows', 'values', 'findings', 'plan',
    'error'}. A database's own error is the check's `error`, never raised; a version that can't be checked at all - no
    connection, a write, a Mongo query - is an ApiError `not_checked`."""
    from . import sqltools
    if data.get('query_type') == 'mongo' or not isinstance(data.get('sql_query'), str):
        raise ApiError("A MongoDB query's plan isn't checked", code='not_checked')
    connection_name = data.get('connection_name')
    if not connection_name:
        raise ApiError('The query names no connection', code='not_checked')
    details = store.get_connection(connection_name)
    dialect = details['db']
    out = {'dialect': dialect, 'checked_at': store.now(), 'rows': rows, 'values': {}, 'findings': [], 'plan': None,
           'error': None}
    if dialect not in DIALECTS:
        out['error'] = f'Plans are checked on PostgreSQL and MySQL connections, not {dialect}'
        return out
    if not sqltools.is_read_only(data['sql_query'], dialect):
        raise ApiError("Only a statement that reads is checked - this one writes", code='not_checked')
    values = sample_values(data.get('query_parameters'), data['sql_query'])
    out['values'] = {name: list(value) if isinstance(value, tuple) else value for name, value in values.items()}
    try:
        sql = sqltools.fill_placeholders(data['sql_query'], values)
        sql = sqltools.paginate(sql, FIRST_PAGE, 0, values, dialect)
        if dialect == 'postgres':
            out['plan'], out['findings'] = _postgres(sql, connection_name, values, rows)
        else:
            out['plan'], out['findings'] = _mysql(sql, connection_name, values, rows)
    except ApiError as failure:
        detail = str(failure.extra.get('detail') or '').splitlines()
        out['error'] = f'{failure.message}: {detail[0][:500]}' if detail else failure.message
    except Exception as failure:  # noqa: BLE001 - the database's own error: the check's answer, never a 500
        out['error'] = str(failure).splitlines()[0][:500] if str(failure) else type(failure).__name__
    return out


def _run(sql, connection_name, values):
    from . import engine
    timeout = min(config.query_timeout() or TIMEOUT, TIMEOUT)
    return engine.execute_sql(sql, connection_name, 1000, 0, values, timeout=timeout, allow_writes=False,
                              key_name='-')


def _count(number):
    return f'{number:,}'


# ---- PostgreSQL ----

def _postgres(sql, connection_name, values, rows):
    import json
    # VERBOSE: a scan names its table's schema only then
    result = _run('EXPLAIN (FORMAT JSON, VERBOSE) ' + sql, connection_name, values)
    plan = result.rows[0][0]
    if isinstance(plan, str):
        plan = json.loads(plan)
    sizes = {}

    def size(node):
        """The table's rows as the planner last counted them (pg_class.reltuples), or None if never counted."""
        key = (node.get('Schema'), node['Relation Name'])
        if key not in sizes:
            # no schema: the table the search path finds
            found = _run('SELECT c.reltuples::bigint FROM pg_class c WHERE c.oid = to_regclass(CASE WHEN :schema = '
                         "'' THEN quote_ident(:table) ELSE quote_ident(:schema) || '.' || quote_ident(:table) END)",
                         connection_name, {'schema': key[0] or '', 'table': key[1]}).rows
            sizes[key] = int(found[0][0]) if found and found[0][0] is not None and found[0][0] >= 0 else None
        return sizes[key]

    findings = []

    def walk(node, streamed):
        kind = node.get('Node Type')
        table = '.'.join(filter(None, (node.get('Schema'), node.get('Relation Name'))))
        if kind == 'Seq Scan' and (node.get('Filter') or not streamed):
            total = size(node)
            if total is None or total >= rows:
                findings.append({
                    'kind': 'full_scan', 'table': table, 'rows': total,
                    'message': f'reads {table} whole' + (f' (about {_count(total)} rows)' if total is not None else
                                                       ' (its size is unknown: it was never analyzed)')
                               + (f", keeping rows where {node['Filter']} - an index on what it filters by would "
                                  'let it read only those' if node.get('Filter') else '')})
        if kind in ('Sort', 'Incremental Sort'):
            sorted_rows = max((child.get('Plan Rows', 0) for child in node.get('Plans', [])), default=0)
            if sorted_rows >= rows:
                keys = ', '.join(node.get('Sort Key', []))
                findings.append({'kind': 'big_sort', 'table': None, 'rows': int(sorted_rows),
                                 'message': f'sorts about {_count(int(sorted_rows))} rows by {keys} for every call - '
                                            'an index in that order would give them sorted'})
        for child in node.get('Plans', []):
            walk(child, streamed and kind in _STREAMING)

    walk(plan[0]['Plan'], True)
    return plan, findings


# ---- MySQL and MariaDB ----

def _mysql(sql, connection_name, values, rows):
    # MySQL's plain EXPLAIN follows its explain_format (TREE, if a server sets it); MariaDB has only the table
    version = str(_run('SELECT VERSION()', connection_name, {}).rows[0][0]).lower()
    form = 'EXPLAIN ' if 'mariadb' in version else 'EXPLAIN FORMAT=TRADITIONAL '
    result = _run(form + sql, connection_name, values)
    names = [str(column).lower() for column in result.columns]
    plan = [dict(zip(names, row, strict=False)) for row in result.rows]
    findings = []
    joined = len(plan) > 1
    for step in plan:
        table = step.get('table')
        access = (step.get('type') or '').upper()
        extra = step.get('extra') or ''
        try:
            examined = int(step.get('rows') or 0)
        except (TypeError, ValueError):
            examined = 0
        if examined < rows or not table:
            continue
        filtered = 'Using where' in extra
        if access == 'ALL' and (filtered or joined or 'filesort' in extra or 'temporary' in extra):
            findings.append({'kind': 'full_scan', 'table': table, 'rows': examined,
                             'message': f'reads {table} whole (about {_count(examined)} rows)'
                                        + (' - an index on what it filters by would let it read only those'
                                           if filtered else '')})
        elif access == 'INDEX' and (filtered or joined):
            findings.append({'kind': 'full_index_scan', 'table': table, 'rows': examined,
                             'message': f"reads all of {table}'s index {step.get('key')} (about {_count(examined)} "
                                        'rows)' + (' - in a join, often a different type, character set or collation '
                                                   'on the two sides, so the index can be read but not looked up'
                                                   if joined else '')})
        if step.get('possible_keys') and not step.get('key'):
            findings.append({'kind': 'index_unused', 'table': table, 'rows': examined,
                             'message': f"could use {table}'s index {step['possible_keys']} but doesn't - often a "
                                        'different type, character set or collation on the two sides of a comparison '
                                        'or join, or a function around the column'})
        if 'filesort' in extra:
            findings.append({'kind': 'big_sort', 'table': table, 'rows': examined,
                             'message': f'sorts about {_count(examined)} rows of {table} for every call - an index in '
                                        'that order would give them sorted'})
        if 'temporary' in extra:
            findings.append({'kind': 'temporary_table', 'table': table, 'rows': examined,
                             'message': f'builds a temporary table from about {_count(examined)} rows of {table}'})
    return plan, findings
