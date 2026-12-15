"""A saved query's steps (ADR 0040, experimental): up to 16 statements on its connection, run in order in one
transaction, committed only if every step succeeds.

A step's SQL takes values three ways, all bound by the driver, never written into the SQL text:

- ``:full_name``, the call's parameters, as any saved query's;
- ``:person.id``, a column of an earlier step's row (that step ``returns: "one"``);
- ``:contact.kind``, a field of the current item, when the step has ``for_each`` (``as`` names the item).

The dotted names are found with sqltools' own ``:name`` marker pattern, so text in literals and comments, ``::``
casts and ``arr[1:2]`` are left alone, and rewritten to reserved flat names (``:qag__person__id``) that the binder
then binds like any other value. No declared parameter may start with ``qag__``.

What is checked when a version is saved (validate()): the steps' shape, each reference resolving to an earlier
step's column or the item's field, and each step being one statement. What a call does (work()): each step in
order, its ``returns`` checked (``409 step_rows``) and its ``max_affected_rows`` (``409 too_many_rows_affected``);
a ``for_each`` step once per item - or, when it is a plain ``INSERT ... VALUES (...)`` whose rows nothing uses,
as one multi-row INSERT, a round trip for all its items. The runner (runners.STEPS_RUNNERS) holds the transaction.
"""
import re
import time
from contextlib import nullcontext

from . import params as param_rules
from . import sqltools
from .errors import ApiError

MAX_STEPS = 16
RETURNS = ('one', 'many', 'none')
DIALECTS = ('postgres', 'mysql', 'sqlite', 'duckdb', 'h2', 'jdbc')  # runners.STEPS_RUNNERS
PREFIX = 'qag__'
MAX_STEP_AFFECTED_ROWS = 100_000  # as an agent write's (definitions.MAX_AGENT_AFFECTED_ROWS)
# Fields of a version that assume one statement that reads: refused with steps
REFUSED_WITH_STEPS = {'cache_ttl': 'a cached answer would skip the writes',
                      'keyset': 'keyset pages one statement that reads'}
_STEP_KEYS = ('name', 'sql', 'returns', 'for_each', 'as', 'max_affected_rows')
_NAME_RE = re.compile(r'^[A-Za-z_]\w*$')
_FIELD_RE = re.compile(r'\.([A-Za-z_]\w*)')
_VALUES_RE = re.compile(r'\bVALUES\s*\(', re.I)
# Bound values in one batched INSERT: SQLite before 3.32 allows 999, the others far more
_BATCH_PARAMS = {'sqlite': 999}
_DEFAULT_BATCH_PARAMS = 30_000


# --------------------------------------------------------------------------------------
# Dotted values
# --------------------------------------------------------------------------------------

def _dotted(sql, dialect):
    """[(start, end, name, field)] for each `:name.field` marker, the field included in the span."""
    found = []
    for match in sqltools._param_re(dialect).finditer(sql):
        if not match.group('name'):
            continue
        field = _FIELD_RE.match(sql, match.end())
        if field:
            found.append((match.start(), field.end(), match.group('name'), field.group(1)))
    return found


_DELTA_TABLE_RE = re.compile(r'\b(?:FINAL|NEW|OLD)\s+TABLE\s*\(', re.I)
_OUTPUT_RE = re.compile(r'\bOUTPUT\s+INSERTED\.', re.I)


def _delta_table(sql):
    """(start, end) of a data change delta table - `FINAL TABLE (INSERT ...)` - with its parentheses, or None. Quotes
    inside the parentheses are skipped."""
    match = _DELTA_TABLE_RE.search(sql)
    if match is None:
        return None
    depth, at, quote = 1, match.end(), None
    while at < len(sql) and depth:
        char = sql[at]
        if quote:
            quote = None if char == quote else quote
        elif char in '\'"':
            quote = char
        elif char == '(':
            depth += 1
        elif char == ')':
            depth -= 1
        at += 1
    return None if depth else (match.start(), at)


def _without_delta_table(sql):
    """`SELECT id FROM FINAL TABLE (INSERT ...)` with the delta table as a plain name - sqlglot reads no delta
    table, and its select list is all that is read here."""
    span = _delta_table(sql)
    return sql if span is None else sql[:span[0]] + 'qag_delta_table' + sql[span[1]:]


def column(row, field):
    """A step's row's value for :step.field - by its exact name, else ignoring case: H2, Oracle and DB2 give an
    unquoted name in capitals (ID for id)."""
    if field in row:
        return row[field]
    folded = field.lower()
    return next(value for name, value in row.items() if str(name).lower() == folded)


def has_column(columns, field):
    return field in columns or field.lower() in {str(name).lower() for name in columns}


def references(sql, dialect=None):
    """Each `:name.field` the SQL uses, once, in order."""
    return list(dict.fromkeys((name, field) for _, _, name, field in _dotted(sql, dialect)))


def flat_name(name, field):
    return f'{PREFIX}{name}__{field}'


def flatten(sql, dialect=None):
    """The SQL with each `:name.field` written as `:qag__name__field`."""
    out, at = [], 0
    for start, end, name, field in _dotted(sql, dialect):
        out.append(sql[at:start])
        out.append(':' + flat_name(name, field))
        at = end
    out.append(sql[at:])
    return ''.join(out)


def plain_names(sql, dialect=None):
    """The call's parameters a step's SQL uses: its `:name` markers, not the dotted ones."""
    return [name for name in sqltools.placeholder_names(flatten(sql, dialect), dialect)
            if not name.startswith(PREFIX)]


def used_parameters(steps, dialect=None):
    """Every call parameter a version's steps use: in their SQL, and as a for_each list - in order, once each."""
    used = {}
    for step in steps:
        for name in plain_names(step['sql'], dialect):
            used[name] = True
        if step.get('for_each'):
            used[step['for_each']] = True
    return list(used)


def columns_of(sql, dialect):
    """The columns a statement names in what it gives back - a RETURNING clause's, else its SELECT list's - read
    by sqlglot without running it; `*` is not a name. None when it can't be parsed.

    Two ways a JDBC database gives back a new row (phase 3) are read too: a select from a data change delta table,
    `SELECT id FROM FINAL TABLE (INSERT ...)` (H2, DB2), by its select list; and SQL Server's `OUTPUT INSERTED.id`."""
    from .sqlflow import _DIALECT_MAP
    try:
        import sqlglot
    except ImportError:
        return None
    text = _without_delta_table(sqltools.substitute_placeholders(flatten(sql, dialect), dialect))
    parsed = None
    for read in (_DIALECT_MAP.get(dialect), *(('tsql',) if _OUTPUT_RE.search(text) else ())):
        try:
            parsed = sqlglot.parse_one(text, read=read)
            break
        except Exception:
            continue
    if parsed is None:
        return None
    returning = parsed.args.get('returning')
    if returning is not None:
        names = [e.alias_or_name for e in returning.expressions]
    else:
        names = list(getattr(parsed, 'named_selects', None) or [])
    return {name for name in names if name and name != '*'}


# --------------------------------------------------------------------------------------
# At save
# --------------------------------------------------------------------------------------

def _refuse(message):
    raise ApiError(message, code='invalid_steps')


def _one_statement(sql, dialect):
    body = sql.strip().rstrip(';').strip()
    masked = sqltools._literals_re(dialect).sub(' ', body)
    return bool(body) and ';' not in masked


def validate(data, query_parameters, dialect):
    """A version's ``steps`` and ``result`` as stored - or ApiError(400 invalid_steps) naming the step. ``dialect``
    is its connection's, or None when the connection isn't there to ask (checked again when it is called)."""
    steps = data.get('steps')
    if not isinstance(steps, list) or not 1 <= len(steps) <= MAX_STEPS:
        _refuse(f'steps must be a list of 1 to {MAX_STEPS} steps')
    declared = param_rules.read_definitions(query_parameters)
    for name in declared:
        if name.startswith(PREFIX):
            _refuse(f"A parameter's name can't start with {PREFIX}: those hold values from earlier steps")
    names = [step.get('name') if isinstance(step, dict) else None for step in steps]
    seen, out = {}, []
    for position, step in enumerate(steps, 1):
        if not isinstance(step, dict):
            _refuse(f'Step {position} must be an object')
        unknown = sorted(set(step) - set(_STEP_KEYS))
        if unknown:
            _refuse(f"Step {position} has unknown field(s): {', '.join(unknown)} (allowed: {', '.join(_STEP_KEYS)})")
        name = step.get('name')
        if not isinstance(name, str) or not _NAME_RE.match(name) or name.startswith(PREFIX):
            _refuse(f'Step {position} needs a name: letters, digits and underscores, not starting with a digit or '
                    f'{PREFIX}')
        if name in seen:
            _refuse(f"Two steps are named '{name}'")
        sql = step.get('sql')
        if not isinstance(sql, str) or not _one_statement(sql, dialect):
            _refuse(f"Step '{name}' needs its sql: one statement")
        if sqltools._BRACE_RE.search(sqltools._literals_re(dialect).sub(' ', sql)):
            _refuse(f"Step '{name}' uses a {{name}} text placeholder - steps bind values only, write :name")
        returns = step.get('returns', 'many')
        if returns not in RETURNS:
            _refuse(f"Step '{name}': returns must be one of: {', '.join(RETURNS)}")
        for_each, item = step.get('for_each'), None
        if for_each is not None:
            spec = declared.get(for_each) if isinstance(for_each, str) else None
            if spec is None or not param_rules.is_object_list(spec):
                _refuse(f"Step '{name}': for_each must name a parameter that is a list of objects (a list whose "
                        '`items` are field rules)')
            if returns == 'one':
                _refuse(f"Step '{name}' runs once per item: returns can be many or none, not one")
            item = step.get('as', for_each)
            if not isinstance(item, str) or not _NAME_RE.match(item) or item.startswith(PREFIX):
                _refuse(f"Step '{name}': as must be a name for the item")
            if item in names:
                _refuse(f"Step '{name}': as is '{item}', which is also a step's name")
        elif 'as' in step:
            _refuse(f"Step '{name}': as names the item of for_each - set for_each too")
        ceiling = step.get('max_affected_rows')
        if ceiling is not None and (not isinstance(ceiling, int) or isinstance(ceiling, bool)
                                    or not 1 <= ceiling <= MAX_STEP_AFFECTED_ROWS):
            _refuse(f"Step '{name}': max_affected_rows must be an integer from 1 to {MAX_STEP_AFFECTED_ROWS:,}")
        for ref, field in references(sql, dialect):
            if item is not None and ref == item:
                if field not in declared[for_each]['fields']:
                    _refuse(f"Step '{name}' uses :{ref}.{field}, but the items of {for_each} have no field {field}")
            elif ref in seen:
                ref_returns, columns = seen[ref]
                if ref_returns != 'one':
                    _refuse(f"Step '{name}' uses :{ref}.{field}: step '{ref}' must be returns one to give it")
                if columns is None:
                    _refuse(f"Step '{name}' uses :{ref}.{field}, but the columns of step '{ref}' couldn't be read - "
                            'name them, e.g. RETURNING id')
                if not has_column(columns, field):
                    _refuse(f"Step '{name}' uses :{ref}.{field}, but step '{ref}' gives no column {field} (it names: "
                            f"{', '.join(sorted(columns)) or 'none'})")
            elif ref in names:
                _refuse(f"Step '{name}' uses :{ref}.{field}, but step '{ref}' comes after it")
            else:
                _refuse(f"Step '{name}' uses :{ref}.{field}, which is no earlier step and not its item")
        for used in plain_names(sql, dialect):
            if used in declared and param_rules.is_object_list(declared[used]):
                _refuse(f"Step '{name}' uses :{used}, a list of objects - a step takes its items through for_each")
        try:
            sqltools.validate_sql(flatten(sql, dialect), dialect=dialect, allow_writes=True)
        except ApiError as error:
            _refuse(f"Step '{name}': {error.message}")
        seen[name] = (returns, columns_of(sql, dialect) if returns == 'one' else None)
        out.append({'name': name, 'sql': sql, 'returns': returns,
                    **({'for_each': for_each, 'as': item} if for_each is not None else {}),
                    **({'max_affected_rows': ceiling} if ceiling is not None else {})})
    result = data.get('result')
    if result is not None and result not in seen:
        _refuse(f"result must name a step (one of: {', '.join(seen)})")
    return out, result


# --------------------------------------------------------------------------------------
# A call
# --------------------------------------------------------------------------------------

class StepFailed(Exception):
    """The database refused a step: which one, which item (None when not item by item), and its error."""

    def __init__(self, step, item, error):
        super().__init__(str(error))
        self.step, self.item, self.error = step, item, error


def writes(step, dialect=None):
    """Whether a step changes data."""
    return not sqltools.is_read_only(flatten(step['sql'], dialect), dialect)


def with_agent_ceilings(saved, dialect):
    """The version as an agent's write runs it (ADR 0008, 0040): each writing step without a max_affected_rows of
    its own held to 1 row - or, for a for_each step, to its list's max_items."""
    declared = param_rules.read_definitions(saved.get('query_parameters'))
    held = []
    for step in saved['steps']:
        if writes(step, dialect) and not step.get('max_affected_rows'):
            ceiling = declared[step['for_each']]['max_items'] if step.get('for_each') in declared else 1
            step = {**step, 'max_affected_rows': ceiling}
        held.append(step)
    return {**saved, 'steps': held}


def result_step(saved):
    """The name of the step whose rows a call answers with."""
    return saved.get('result') or saved['steps'][-1]['name']


def result_sql(saved, dialect):
    """The result step's SQL, its dotted values flattened - as check_steps() masks it."""
    name = result_step(saved)
    return flatten(next(step['sql'] for step in saved['steps'] if step['name'] == name), dialect)


_TARGET_RE = re.compile(r'^\s*(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE\s+INTO)\s+'
                        r'((?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w$]+)(?:\s*\.\s*(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w$]+))*)',
                        re.I)


def result_as_select(saved, dialect):
    """The result step's rows as one statement that reads, for describing their columns (ADR 0034) without running
    a write: the step itself when it reads; `SELECT <what it gives back> FROM <the table written>` for a write's
    RETURNING, SQL Server's OUTPUT INSERTED, or a select from a data change delta table (`FINAL TABLE (INSERT ...)`,
    H2 and DB2). ApiError(not_described) for a write that gives no rows, or one whose rows can't be read so."""
    sql = result_sql(saved, dialect)
    name = result_step(saved)
    span = _delta_table(sql)
    if span is not None:
        target = _TARGET_RE.match(sql[span[0]:span[1]][sql[span[0]:span[1]].index('(') + 1:])
        if target is None:
            raise ApiError(f"The result step '{name}' selects from a change whose table can't be read",
                           code='not_described')
        return sql[:span[0]] + target.group(1) + sql[span[1]:]
    if sqltools.is_read_only(sql, dialect):
        return sql
    from .sqlflow import _DIALECT_MAP
    try:
        import sqlglot
        from sqlglot import exp
    except ImportError:
        raise ApiError('Describing a write needs sqlglot', code='not_described') from None
    text = sqltools.substitute_placeholders(sql, dialect)
    parsed = None
    for read in (_DIALECT_MAP.get(dialect), *(('tsql',) if _OUTPUT_RE.search(text) else ())):
        try:
            parsed = sqlglot.parse_one(text, read=read)
            break
        except Exception:
            continue
    returning = parsed.args.get('returning') if parsed is not None else None
    if returning is None:
        raise ApiError(f"The result step '{name}' writes and gives back no rows", code='not_described')
    target = parsed.this.this if isinstance(parsed.this, exp.Schema) else parsed.this  # INSERT INTO t (cols)
    if not isinstance(target, exp.Table) or sqltools.sqlglot_arg(parsed, 'from') or parsed.args.get('using') \
            or parsed.args.get('joins'):
        raise ApiError(f"The result step '{name}' gives back what a change to more than one table returns",
                       code='not_described')
    expressions = []
    for expression in returning.expressions:
        expression = expression.copy()
        for column in expression.find_all(exp.Column):  # SQL Server's INSERTED.id is the table's id
            if column.table.lower() in ('inserted', 'deleted'):
                column.set('table', None)
        expressions.append(expression)
    return exp.select(*expressions).from_(target.copy()).sql(dialect=_DIALECT_MAP.get(dialect))


def batch_parts(sql, dialect):
    """(head, row) when the statement is `INSERT ... VALUES (row)` with nothing after the row - so items can be sent
    as one `INSERT ... VALUES (row 1), (row 2), ...` - else None."""
    if sqltools.first_keyword(sql, dialect) != 'insert' or dialect == 'jdbc':
        # a generic JDBC connection may be Oracle, which has no multi-row VALUES: its items go one by one
        return None
    masked = sqltools._literals_re(dialect).sub(lambda m: ' ' * len(m.group()), sql)  # positions kept
    found = list(_VALUES_RE.finditer(masked))
    if len(found) != 1:
        return None
    start = found[0].end() - 1
    depth, end = 0, None
    for position in range(start, len(masked)):
        if masked[position] == '(':
            depth += 1
        elif masked[position] == ')':
            depth -= 1
            if depth == 0:
                end = position + 1
                break
    if end is None or masked[end:].strip().rstrip(';').strip():
        return None
    return sql[:start], sql[start:end]


def _row_for(row, index, dialect):
    """The row's markers renamed for item `index`: `:x` -> `:qag__r3__x`."""
    def rename(match):
        return f":{PREFIX}r{index}__{match.group('name')}" if match.group('name') else match.group(0)
    return sqltools._param_re(dialect).sub(rename, row)


def work(steps, sqls, values, result, dialect, timeout=None, span=None):
    """The `work(execute)` a runners.STEPS_RUNNERS runner calls inside its transaction: runs `steps` (their SQL
    already flattened and checked, as `sqls`) with the call's resolved `values`. Answers ((columns, rows) of the
    `result` step, [{name, rows, ms}] for each step). `span(sql)`, if given, is a trace span around each step."""
    scalars = {name: value for name, value in values.items()
               if not (isinstance(value, tuple) and value and isinstance(value[0], dict))}
    deadline = time.monotonic() + timeout if timeout else None

    def run(execute):
        one_rows, answers, timings = {}, {}, []
        for step, sql in zip(steps, sqls, strict=True):
            if deadline is not None and time.monotonic() > deadline:
                from .runners import _timed_out
                raise _timed_out(timeout)
            started = time.perf_counter()
            refs = references(step['sql'], dialect)
            item_name = step.get('as')

            def bind(item, refs=refs, item_name=item_name):
                bound = dict(scalars)
                for name, field in refs:
                    bound[flat_name(name, field)] = item[field] if name == item_name else column(one_rows[name],
                                                                                                  field)
                return bound

            def attempt(statement, bound, index, step=step, sql=sql):
                try:
                    with span(sql) if span is not None else nullcontext():
                        return execute(statement, bound)
                except ApiError:
                    raise
                except Exception as error:
                    raise StepFailed(step['name'], index, error) from error

            columns, rows, affected = [], [], 0
            if step.get('for_each'):
                items = values.get(step['for_each']) or ()
                parts = batch_parts(sql, dialect) if len(items) > 1 and step['returns'] == 'none' else None
                if parts is not None:
                    head, row = parts
                    names = [m.group('name') for m in sqltools._param_re(dialect).finditer(row) if m.group('name')]
                    per_chunk = max(1, _BATCH_PARAMS.get(dialect, _DEFAULT_BATCH_PARAMS) // max(1, len(names)))
                    for first in range(0, len(items), per_chunk):
                        chunk = items[first:first + per_chunk]
                        bound = dict(scalars)
                        for index, item in enumerate(chunk, first):
                            values_of = bind(item)
                            bound.update({f'{PREFIX}r{index}__{name}': values_of.get(name) for name in names})
                        statement = head + ', '.join(_row_for(row, index, dialect)
                                                     for index in range(first, first + len(chunk)))
                        affected += attempt(statement, bound, None)[2]
                else:
                    for index, item in enumerate(items):
                        columns, step_rows, changed = attempt(sql, bind(item), index)
                        rows.extend(step_rows)
                        affected += changed
            else:
                columns, step_rows, affected = attempt(sql, bind(None), None)
                rows = list(step_rows)
            if step['returns'] == 'one' and len(rows) != 1:
                raise ApiError(f"Step '{step['name']}' gave {len(rows)} rows, and it must give one - nothing was "
                               'changed', 409, code='step_rows', step=step['name'])
            if step['returns'] == 'none' and rows:
                raise ApiError(f"Step '{step['name']}' gave rows, and it must give none - nothing was changed", 409,
                               code='step_rows', step=step['name'])
            ceiling = step.get('max_affected_rows')
            if ceiling is not None and affected > ceiling:
                raise ApiError(f"Step '{step['name']}' would have changed {affected} rows, and it may change at "
                               f'most {ceiling} - nothing was changed', 409, code='too_many_rows_affected',
                               step=step['name'])
            if step['returns'] == 'one':
                one_rows[step['name']] = dict(zip(columns, rows[0], strict=False))
            answers[step['name']] = (columns, rows)
            timings.append({'name': step['name'], 'rows': affected,
                            'ms': round((time.perf_counter() - started) * 1000, 2)})
        return answers[result], timings
    return run
