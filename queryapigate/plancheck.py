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

A version is checked when it's published through the API (at_publish()), and a collection import checks what it
publishes (for_import()): the load test's problems were all there to see before the first call, but nobody asked.
Its findings come back in the answer and are logged; nothing is stored, and nothing is refused.
QUERYAPIGATE_PLAN_CHECK_ON_PUBLISH=off turns it off.
"""
import logging
import time

from . import config, store
from .errors import ApiError

log = logging.getLogger('queryapigate')

ROWS = 10_000  # a table at least this big, read whole, is a finding
TIMEOUT = 10.0  # seconds: EXPLAIN plans, it doesn't run
IMPORT_BUDGET = 30.0  # seconds an import's checks may take together: the rest are left to `queryapigate check-plans`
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
    if isinstance(data.get('steps'), list):
        return _check_steps(data, rows)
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
    out['values'] = _shown(values)
    out['plan'], out['findings'], out['error'] = _explain(data['sql_query'], connection_name, dialect, values, rows,
                                                          paged=True, definitions=data.get('query_parameters'))
    return out


def _shown(values):
    return {name: list(value) if isinstance(value, tuple) else value for name, value in values.items()}


def _explain(sql, connection_name, dialect, values, rows, paged, definitions=None):
    """(plan, findings, error): EXPLAIN of `sql` bound to `values` - the first page's window when `paged`. A database's
    own error is the error, never raised."""
    from . import sqltools
    try:
        sql = sqltools.fill_placeholders(sql, values, dialect, definitions=definitions)
        if paged:
            sql = sqltools.paginate(sql, FIRST_PAGE, 0, values, dialect)
        plan, findings = (_postgres if dialect == 'postgres' else _mysql)(sql, connection_name, values, rows)
        return plan, findings, None
    except ApiError as failure:
        detail = str(failure.extra.get('detail') or '').splitlines()
        return None, [], f'{failure.message}: {detail[0][:500]}' if detail else failure.message
    except Exception as failure:  # noqa: BLE001 - the database's own error: the check's answer, never a 500
        return None, [], str(failure).splitlines()[0][:500] if str(failure) else type(failure).__name__


# A value from an earlier step's row, or a field of the item (ADR 0040), stands in as this: its type isn't known before
# the call, and a quoted '1' compares with a number or a string column alike - NULL would let the planner skip the read
_EARLIER = '1'


def _check_steps(data, rows):
    """check() of a query with steps (ADR 0040): each step that reads explained on its own, as the call runs it (no
    page window); a step that writes isn't checked, as one statement that writes isn't. `steps`: [{'name', 'checked',
    'values', 'findings', 'plan', 'error'}]; the top level's `findings` are every step's, each naming its `step`."""
    from . import sqltools, steps
    connection_name = data.get('connection_name')
    if not connection_name:
        raise ApiError('The query names no connection', code='not_checked')
    dialect = store.get_connection(connection_name)['db']
    out = {'dialect': dialect, 'checked_at': store.now(), 'rows': rows, 'values': {}, 'findings': [], 'plan': None,
           'error': None, 'steps': []}
    if dialect not in DIALECTS:
        out['error'] = f'Plans are checked on PostgreSQL and MySQL connections, not {dialect}'
        return out
    if all(steps.writes(step, dialect) for step in data['steps']):
        raise ApiError('Only a step that reads is checked - each of these writes', code='not_checked')
    for step in data['steps']:
        flat = steps.flatten(step['sql'], dialect)
        entry = {'name': step['name'], 'checked': False, 'values': {}, 'findings': [], 'plan': None, 'error': None}
        out['steps'].append(entry)
        if not sqltools.is_read_only(flat, dialect):
            continue
        values = sample_values(data.get('query_parameters'), flat)
        values.update({name: _EARLIER for name in values if name.startswith(steps.PREFIX)})
        entry['checked'] = True
        entry['values'] = {_dotted_name(name): value for name, value in _shown(values).items()}
        entry['plan'], entry['findings'], entry['error'] = _explain(flat, connection_name, dialect, values, rows,
                                                                    paged=False)
        out['values'].update({name: value for name, value in entry['values'].items() if '.' not in name})
        out['findings'].extend({**finding, 'step': step['name']} for finding in entry['findings'])
    return out


def _dotted_name(name):
    from . import steps
    if not name.startswith(steps.PREFIX):
        return name
    head, _, field = name[len(steps.PREFIX):].partition('__')
    return f'{head}.{field}'


def at_publish(name, version, data, say=True):
    """The check of a version just published, as POST .../plan answers it - or None when there's nothing to check:
    QUERYAPIGATE_PLAN_CHECK_ON_PUBLISH is off, or it isn't a statement that reads on a PostgreSQL or MySQL
    connection. Never raises: publishing is done, and a check is a warning. Findings are logged, unless ``say`` is
    false (the CLI prints them)."""
    if not config.plan_check_on_publish() or not _checkable(data):
        return None
    try:
        result = check(data)
    except ApiError:  # a statement that writes
        return None
    except Exception:  # noqa: BLE001 - the version is published either way
        log.warning("Could not check the plan of saved query '%s' v%s", name, version, exc_info=True)
        return None
    if result['findings'] and say:
        found = '; '.join(f"{finding['kind']} on {finding['table'] or 'a table'}" for finding in result['findings'])
        log.warning("Saved query '%s' v%s, just published, has a plan to look at: %s - see Check plan on its SQL tab, "
                    'or POST /api/v1/queries/%s/versions/%s/plan', name, version, found, name, version)
    return {'query': name, 'version': version, **result}


def for_import(names, budget=IMPORT_BUDGET, say=True):
    """The checks of the published versions of ``names`` (a collection import's), in order, until ``budget`` seconds
    have passed: (checks, whether every one was checked)."""
    started = time.monotonic()
    checks = []
    for name in names:
        if time.monotonic() - started >= budget:
            return checks, False
        _content, number, data = _published(name)
        if data is None:
            continue
        found = at_publish(name, number, data, say)
        if found is not None:
            checks.append(found)
    return checks, True


def summary_lines(checks, complete):
    """What `queryapigate collection import` prints of an import's checks: a line per finding, or that none were."""
    lines = []
    for entry in checks:
        head = f"  {entry['query']} v{entry['version']}"
        if entry['error']:
            lines.append(f"{head}: plan not checked - {entry['error']}")
        for finding in entry['findings']:
            lines.append(f"{head}: {finding['kind']} - {finding['message']}")
    if lines:
        lines.insert(0, f'Plan check (experimental): {sum(bool(e["findings"]) for e in checks)} of {len(checks)} '
                        'checked queries have a plan to look at')
    elif checks:
        lines.append(f'Plan check (experimental): nothing reads or sorts a big table in the {len(checks)} checked')
    if not complete:
        lines.append('Plan check: time ran out - `queryapigate check-plans` checks the rest')
    return lines


def _published(name):
    if not store.saved_query_exists(name):  # deleted since
        return None, None, None
    content = store.load_versions(name, with_history=False)
    number = store.read_published(content)
    return content, number, content.get(str(number)) if number is not None else None


def _checkable(data):
    """Whether ``data`` is SQL on a connection whose plans are checked - without a round trip to the database."""
    if data.get('query_type') == 'mongo' or not isinstance(data.get('sql_query') or data.get('steps'),
                                                           (str, list)):
        return False
    try:
        details = store.get_connection(data.get('connection_name')) if data.get('connection_name') else None
    except ApiError:
        return False
    return details is not None and details.get('db') in DIALECTS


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
