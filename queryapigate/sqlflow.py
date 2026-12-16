"""Best-effort table/join extraction from a saved query's SQL, via `sqlglot`.

This is purely for the Access tab's "Query flow" visualization - it is never consulted by
sqltools.validate_sql or anything on the execution path, and it must never raise: a parse
failure just means the visualization shows nothing for that query, not a broken screen.
"""
import copy
import functools
import re

from . import sqltools

# sqlglot's dialect names for the dialects this project can meaningfully parse. H2 and JDBC
# connections can point at any vendor's SQL over a generic bridge - there is no "generic JDBC"
# sqlglot dialect to guess at, so those (and mongo, which has no SQL at all) are left out on
# purpose, not as a gap to fill later.
_DIALECT_MAP = {'mysql': 'mysql', 'postgres': 'postgres', 'clickhouse': 'clickhouse',
                'sqlite': 'sqlite', 'duckdb': 'duckdb', 'trino': 'trino'}


def pretty_print(sql, dialect):
    """A real, sqlglot-formatted rendering of `sql`, or None when that isn't possible - an
    unsupported dialect, a legacy `{name}` placeholder (sqlglot has no notion of this project's
    own text-substitution convention and misparses it as a struct literal - a bound `:name`
    parameter needs no such care, since sqlglot parses and round-trips it natively), or a query
    sqlglot can't parse or print. Never raises."""
    if dialect not in _DIALECT_MAP or sqltools._BRACE_RE.search(sql):
        return None
    try:
        import sqlglot
    except ImportError:
        return None
    from sqlglot import exp
    sqlglot_dialect = _DIALECT_MAP[dialect]

    def as_written(node):
        # a bound :name, printed as written: each dialect's own form - PostgreSQL's %(name)s (sqlglot 30), DuckDB's
        # $name, ClickHouse's {name: } - isn't what QueryAPIGate binds, so formatted SQL saved back would break
        return exp.var(f':{node.name}') if isinstance(node, exp.Placeholder) and node.name else node
    try:
        parsed = sqlglot.parse_one(sql, read=sqlglot_dialect).transform(as_written)
        return parsed.sql(dialect=sqlglot_dialect, pretty=True)
    except Exception:
        return None


def extract_flow(sql, dialect):
    """Return {'tables': [name, ...], 'sources': [{'catalog', 'schema', 'table'}, ...],
    'joins': [{'left', 'right', 'type', 'on'}, ...], 'formatted', 'error'}.

    `tables` is every table name in the statement, CTE names included, bare. `sources` is the real tables it reads,
    each with the schema (or database) and catalog it was named with - None where the SQL leaves them to the
    connection - and no CTEs, in the order the SQL names them: what the Console's Flow tab draws.

    `error` is set (and tables/joins/formatted are empty/None) whenever real analysis isn't
    possible - an unsupported dialect, sqlglot missing, or a query sqlglot can't parse - and is
    meant to be shown to the user as a plain explanatory line, never as a failure. `formatted` can
    independently be None even when tables/joins succeeded - see pretty_print().
    """
    if dialect not in _DIALECT_MAP:
        return {'tables': [], 'sources': [], 'joins': [], 'formatted': None,
                'error': f"SQL analysis isn't available for '{dialect}' connections"}
    try:
        import sqlglot
        from sqlglot import exp
    except ImportError:
        return {'tables': [], 'sources': [], 'joins': [], 'formatted': None, 'error': 'sqlglot is not installed'}

    sqlglot_dialect = _DIALECT_MAP[dialect]
    try:
        parsed = sqlglot.parse_one(sqltools.substitute_placeholders(sql, dialect), read=sqlglot_dialect)
    except Exception:
        return {'tables': [], 'sources': [], 'joins': [], 'formatted': None, 'error': 'Could not analyze this query'}

    tables = []
    seen = set()
    for table in parsed.find_all(exp.Table):
        name = table.name
        if name and name not in seen:
            seen.add(name)
            tables.append(name)

    def table_name(node):
        return node.name if isinstance(node, exp.Table) else node.alias_or_name

    joins = []
    for select in parsed.find_all(exp.Select):
        from_ = sqltools.sqlglot_arg(select, 'from')
        prev = table_name(from_.this) if from_ else None
        for join in select.args.get('joins') or []:
            right = table_name(join.this)
            on = join.args.get('on')
            kind = (join.kind or join.side or '').upper()
            joins.append({'left': prev, 'right': right, 'type': (kind + ' JOIN').strip(),
                          'on': on.sql(dialect=sqlglot_dialect)[:200] if on else ''})
            prev = right

    return {'tables': tables, 'sources': _sources(parsed, sql), 'joins': joins,
            'formatted': pretty_print(sql, dialect), 'error': None}


def _sources(parsed, sql):
    """The real tables `parsed` reads, as {'catalog', 'schema', 'table'} with the parts named in the SQL (None where it
    leaves one to the connection), CTEs left out (tableguard's scoping walk), in the order the SQL names them. Empty if
    the statement is nested too deep to walk."""
    from . import tableguard
    text = sql.lower()

    def key(node):
        return (node.catalog or None, node.db or None, node.name)
    try:
        found = tableguard.real_tables(parsed, key)
    except RecursionError:
        return []

    def where(k):  # the SQL's own order: where the table's name first appears (sqlglot 25 keeps no positions)
        found_at = re.search(r'(?<![\w$])' + re.escape(k[2].lower()) + r'(?![\w$])', text)
        return (found_at.start() if found_at else len(text), k[2])
    return [{'catalog': catalog, 'schema': schema, 'table': table}
            for catalog, schema, table in sorted(found, key=where)]


# A bound parameter's stand-in while the SQL is analysed for describe_flow(): a number, which parses wherever a value
# may stand (a comparison, IN, LIMIT, a function's argument), unique to the parameter, so where each one is used can
# be read back from the tree. One the SQL itself writes is taken for a parameter - a number this long, never in
# practice.
_MARK_BASE = 739104682500000
_MARK_RE = re.compile(r'(?<!\d)7391046825\d{5}(?!\d)')
_MAX_OUTPUTS = 64  # result columns traced to their sources; lineage costs about a millisecond each
_TEXT_MAX = 160
_CLAUSES = ('WITH', 'SUBQUERY', 'JOIN', 'WHERE', 'GROUP BY', 'HAVING', 'WINDOW', 'UNION', 'DISTINCT', 'ORDER BY',
            'LIMIT')


def describe_flow(sql, dialect):
    """extract_flow(), and what the SQL does with what it reads - each part best effort, empty when it can't be told,
    and never raising:

    - `columns`: [{'table', 'columns'}] - the columns read from each real table, anywhere in the statement (joins,
      filters, grouping as well as the result), in the order of `sources`; a column the SQL leaves unqualified in a
      query of several tables isn't placed without the table's schema, and is left out;
    - `parameters`: [{'name', 'clause', 'text'}] - where each bound parameter is used: the clause (WHERE, HAVING,
      JOIN, LIMIT, ...; VALUES and SET in a write) and the condition it is in, as written (`f.category = :category`);
    - `outputs`: [{'name', 'sources', 'expression'}] - each result column traced to the table columns it comes from
      (`film.title`; `orders.*` for a `SELECT *` the SQL doesn't spell out), and the expression computing it when it
      isn't a column as it is (`COUNT(*)`, `RANK() OVER (...)`); the first 64;
    - `ctes`: [{'name', 'reads'}] - each CTE and the tables or earlier CTEs it reads; `reads`: what the statement
      outside its CTEs reads;
    - `clauses`: the shape of it - which of WITH, SUBQUERY, JOIN, WHERE, GROUP BY, HAVING, WINDOW, UNION, DISTINCT,
      ORDER BY and LIMIT it has;
    - `changes`: what a write does, one entry per INSERT, UPDATE, DELETE or MERGE, in the order they run - a writable
      CTE's before the statement's own (_changes()). Read for H2 and JDBC connections too, whose `error` says the rest
      isn't: these statements are plain enough for sqlglot's own dialect.

    And each join's `left` is the table its condition joins to, where extract_flow() has the table before it in the
    FROM: `rental r JOIN film f ON ... JOIN customer c ON c.customer_id = r.customer_id` joins customer to rental,
    not to film.

    For the Console's Query flow. Cached: a saved version's SQL never changes, and tracing lineage takes tens of
    milliseconds for a wide query."""
    flow = dict(extract_flow(sql, dialect))
    if flow['error']:
        flow.update(copy.deepcopy(EMPTY_DETAIL))
        if dialect not in _DIALECT_MAP:
            flow['changes'] = _plain_changes(sql, dialect)
        return flow
    detail = _detail(sql, dialect)
    lefts = detail.pop('join_lefts')
    if len(lefts) == len(flow['joins']):  # the same joins, in the same order: each one's own left side
        flow['joins'] = [{**join, 'left': left or join['left']}
                         for join, left in zip(flow['joins'], lefts, strict=True)]
    flow.update(detail)
    return flow


def describe_steps(query_steps, dialect):
    """describe_flow() for a query with steps (ADR 0040): each step's own flow, under `steps` - with its name, what it
    writes (`writes`: INSERT, UPDATE, DELETE ... or None for a read), the list it runs once per item for, the columns
    it gives back (`gives`: its RETURNING or SELECT list's names), and its dotted values as written (`:person.id`) -
    and `links`: [{'from', 'column', 'to'}], each value a step takes from an
    earlier step's row. The top level is every step's tables together, for what reads only that; no joins or detail of
    its own."""
    from . import steps
    names = [step['name'] for step in query_steps]
    described, links, sources, tables = [], [], [], []
    for at, step in enumerate(query_steps):
        flat = steps.flatten(step['sql'], dialect)
        flow = describe_flow(flat, dialect)
        for use in flow['parameters']:
            use['name'] = _unflatten(use['name'])
            use['text'] = _unflatten(use['text'])
        for output in flow['outputs']:
            if output.get('expression'):
                output['expression'] = _unflatten(output['expression'])
        flow['changes'] = _unflatten_all(flow['changes'])
        if flow.get('formatted'):
            flow['formatted'] = _unflatten(flow['formatted'])
        for name, column in steps.references(step['sql'], dialect):
            if name in names[:at]:
                links.append({'from': name, 'column': column, 'to': step['name']})
        # what it does to data - an INSERT inside SELECT ... FROM FINAL TABLE (INSERT ...) too
        writes = None if sqltools.is_read_only(flat, dialect) else (
            ', '.join(sorted(op.upper() for op in sqltools.write_operations(flat, dialect)))
            or (sqltools.first_keyword(flat, dialect) or 'SQL').upper())
        described.append({'name': step['name'], 'writes': writes, 'for_each': step.get('for_each'),
                          'as': step.get('as') or step.get('for_each'),
                          'gives': sorted(steps.columns_of(step['sql'], dialect) or []), **flow})
        for source in flow['sources']:
            if source not in sources:
                sources.append(source)
        tables.extend(table for table in flow['tables'] if table not in tables)
    # never an error of its own: a step that can't be analyzed (an H2 or JDBC connection) says so in its lane, and the
    # steps, what each writes and the links between them are known without it
    return {'tables': tables, 'sources': sources, 'joins': [], 'formatted': None, **EMPTY_DETAIL, 'error': None,
            'steps': described, 'links': links}


def _unflatten(text):
    """:qag__person__id back to :person.id, as the step was written."""
    return re.sub(r'\bqag__([A-Za-z_]\w*?)__([A-Za-z_]\w*)', r'\1.\2', text)


def _unflatten_all(value):
    if isinstance(value, str):
        return _unflatten(value)
    if isinstance(value, list):
        return [_unflatten_all(v) for v in value]
    return {k: _unflatten_all(v) for k, v in value.items()} if isinstance(value, dict) else value


EMPTY_DETAIL: dict[str, list] = {'columns': [], 'parameters': [], 'outputs': [], 'ctes': [], 'reads': [],
                                 'clauses': [], 'changes': []}


@functools.lru_cache(maxsize=256)
def _detail_cached(sql, dialect):
    return _detail_uncached(sql, dialect)


def _detail(sql, dialect):
    return copy.deepcopy(_detail_cached(sql, dialect))  # so nothing a caller does to it changes the cached one


def _marked(sql, dialect):
    """`sql` with each bound `:name` (and legacy `{name}`) replaced by its own number, and {number: name}."""
    names = []

    def mark(name):
        if name not in names:
            names.append(name)
        return str(_MARK_BASE + names.index(name))
    sql = sqltools._param_re(dialect).sub(lambda m: mark(m.group('name')) if m.group('name') else m.group(0), sql)
    sql = sqltools._BRACE_RE.sub(lambda m: mark(m.group(1)), sql)
    return sql, {str(_MARK_BASE + i): name for i, name in enumerate(names)}


def _detail_uncached(sql, dialect):
    try:
        import sqlglot
        marked, names = _marked(sql, dialect)
        parsed = sqlglot.parse_one(marked, read=_DIALECT_MAP[dialect])
    except Exception:
        return {**EMPTY_DETAIL, 'join_lefts': []}
    read = _DIALECT_MAP[dialect]

    text = _writer(names, read)
    out = {**EMPTY_DETAIL, 'join_lefts': []}
    for key, part in (('join_lefts', lambda: _join_lefts(parsed)),
                      ('parameters', lambda: _parameters(parsed, names, text)),
                      ('clauses', lambda: _clauses(parsed)),
                      ('ctes', lambda: _ctes(parsed)),
                      ('reads', lambda: _reads(parsed)),
                      ('changes', lambda: _changes(parsed, names, text)),
                      ('columns', lambda: _columns(parsed, read)),
                      ('outputs', lambda: _outputs(parsed, read, text))):
        try:
            out[key] = part()
        except Exception:  # RecursionError included: one part that can't be told leaves the rest
            out[key] = []
    return out


def _join_lefts(parsed):
    """For each join, in extract_flow()'s order, the table (or CTE, or subquery alias) its ON condition joins the new
    one to - the first other one it names - or None when the condition doesn't say (USING, no condition)."""
    from sqlglot import exp
    lefts = []
    for select in parsed.find_all(exp.Select):
        from_ = sqltools.sqlglot_arg(select, 'from')
        named = {}
        for source in ([from_.this] if from_ else []) + [join.this for join in select.args.get('joins') or []]:
            name = source.name if isinstance(source, exp.Table) else source.alias_or_name
            named[source.alias_or_name] = name
            named[name] = name
        for join in select.args.get('joins') or []:
            right = join.this.alias_or_name
            on = join.args.get('on')
            others = [c.table for c in (on.find_all(exp.Column) if on else ()) if c.table and c.table != right]
            lefts.append(next((named[t] for t in others if t in named), None))
    return lefts


def _parameters(parsed, names, text):
    from sqlglot import exp
    clause_of = ((exp.Where, 'WHERE'), (exp.Having, 'HAVING'), (exp.Join, 'JOIN'), (exp.Limit, 'LIMIT'),
                 (exp.Fetch, 'LIMIT'), (exp.Offset, 'OFFSET'), (exp.Order, 'ORDER BY'), (exp.Group, 'GROUP BY'),
                 (exp.Select, 'SELECT'), (exp.OnConflict, 'ON CONFLICT'), (exp.Values, 'VALUES'), (exp.Update, 'SET'))
    arithmetic = (exp.DPipe, exp.Add, exp.Sub, exp.Mul, exp.Div, exp.Connector)
    found = []
    for literal in parsed.find_all(exp.Literal):
        if literal.this not in names:
            continue
        node, condition, clause = literal, None, None
        while node.parent is not None and clause is None:
            node = node.parent
            if condition is None and isinstance(node, (exp.Predicate, exp.Binary)) and not isinstance(node, arithmetic):
                condition = node
            clause = next((label for kind, label in clause_of if isinstance(node, kind)), None)
        use = {'name': names[literal.this], 'clause': clause or 'SELECT', 'text': text(condition or literal)}
        if use not in found:
            found.append(use)
    order = list(names.values())
    return sorted(found, key=lambda use: order.index(use['name']))


def _plain_changes(sql, dialect):
    """`changes` for a connection sqlglot has no dialect for (H2, JDBC), read as standard SQL - the INSERT inside H2's
    and DB2's `FINAL TABLE (...)`, SQL Server's `OUTPUT INSERTED` too. Empty when it can't be."""
    try:
        import sqlglot

        from . import steps
        span = steps._delta_table(sql)
        inner = sql if span is None else sql[span[0]:span[1]].split('(', 1)[1][:-1]
        marked, names = _marked(inner, dialect)
        read = 'tsql' if steps._OUTPUT_RE.search(inner) else None
        parsed = sqlglot.parse_one(marked, read=read)
        changes = _changes(parsed, names, _writer(names, read))
        if span is not None and changes:  # what it gives back is the select around it
            changes[-1]['gives'] = _selected(sqlglot.parse_one(steps._without_delta_table(sql)))
        return changes
    except Exception:
        return []


def _selected(node):
    return [e.alias_or_name or '*' for e in node.expressions]


def _writer(names, read):
    """A node as SQL text, its parameters by name, cut at _TEXT_MAX."""
    def text(node):
        written = _MARK_RE.sub(lambda m: ':' + names.get(m.group(0), '?'), node.sql(dialect=read))
        return written if len(written) <= _TEXT_MAX else written[:_TEXT_MAX - 1] + '…'
    return text


def _changes(parsed, names, text):
    """What a write does: for each INSERT, UPDATE, DELETE or MERGE - a writable CTE's first, then the statement's own -
    {'operation', 'cte' (its name, or None), 'schema', 'table', 'columns', 'where', 'conflict', 'rows', 'gives'}:

    - `columns`: [{'name', 'value', 'parameters', 'sources'}] - each column it sets, in order, with the value as
      written, the parameters in it and the columns it reads (`film.category`; `p.id` for a CTE's). `name` is None for
      an INSERT that lists no columns, `value` None for one whose SELECT is a `*`;
    - `where`: each condition of its filter, split at AND, as {'text', 'parameters', 'sources'};
    - `conflict`: what it does when the row exists, as written (`ON CONFLICT(id) DO NOTHING`);
    - `rows`: how many rows its VALUES lists - `columns` are the first one's - or None when it has none;
    - `gives`: the columns its RETURNING names."""
    from sqlglot import exp
    kinds = {exp.Insert: 'INSERT', exp.Update: 'UPDATE', exp.Delete: 'DELETE', exp.Merge: 'MERGE'}
    nodes = [(cte.alias_or_name, cte.this) for cte in parsed.find_all(exp.CTE) if type(cte.this) in kinds]
    if type(parsed) in kinds:
        nodes.append((None, parsed))

    def used(node):
        found = []
        for literal in node.find_all(exp.Literal):
            if literal.this in names and names[literal.this] not in found:
                found.append(names[literal.this])
        return found

    def described(node, aliases, only):
        sources = []
        for column in node.find_all(exp.Column):
            table = aliases.get(column.table) if column.table else only
            source = f'{table}.{column.name}'
            if table and column.name and column.name != '*' and source not in sources:
                sources.append(source)
        return {'parameters': used(node), 'sources': sources}

    changes = []
    for cte, node in nodes:
        target = node.this.this if isinstance(node.this, exp.Schema) else node.this
        if not isinstance(target, exp.Table):
            continue
        value = node.args.get('expression')
        from_ = [sqltools.sqlglot_arg(node, 'from'), node.args.get('using')]
        tables = [target] if not isinstance(node, exp.Insert) else []
        for scope in [*from_, *(target.args.get('joins') or []), value]:
            if isinstance(scope, exp.Expression) and not isinstance(scope, exp.Values):
                tables += list(scope.find_all(exp.Table))
        aliases = {}
        for table in tables:
            aliases.setdefault(table.alias_or_name, table.name)
            aliases.setdefault(table.name, table.name)
        only = tables[0].name if len({t.name for t in tables}) == 1 else None
        pairs, rows = [], None
        if isinstance(node, exp.Insert):
            listed = [c.name for c in node.this.expressions] if isinstance(node.this, exp.Schema) else []
            first = value
            while isinstance(first, (exp.Union, exp.Subquery)):
                first = first.this if isinstance(first, exp.Subquery) else first.left
            if isinstance(first, exp.Values):
                rows = len(first.expressions)
                values = list(first.expressions[0].expressions) if rows else []
            else:
                values = [e.unalias() for e in first.expressions] if isinstance(first, exp.Select) else []
                if node.args.get('by_name') and isinstance(first, exp.Select):  # DuckDB: matched by the result's names
                    listed = [e.alias_or_name for e in first.expressions]
            if any(isinstance(v, exp.Star) or (isinstance(v, exp.Column) and v.name == '*') for v in values):
                values = []  # which column gets what depends on the table it reads
            pairs = [(listed[i] if i < len(listed) else None, values[i] if i < len(values) else None)
                     for i in range(max(len(listed), len(values)))]
        elif isinstance(node, exp.Update):
            for item in node.expressions:
                if isinstance(item, exp.EQ) and isinstance(item.this, exp.Tuple) \
                        and isinstance(item.expression, exp.Tuple):  # SET (a, b) = (1, 2)
                    pairs += [(c.name, v) for c, v in zip(item.this.expressions, item.expression.expressions,
                                                          strict=False)]
                elif isinstance(item, exp.EQ):
                    pairs.append((item.this.name or text(item.this), item.expression))
        filters = []
        where = node.args.get('where')
        if where is not None:
            filters = list(where.this.flatten()) if isinstance(where.this, exp.And) else [where.this]
        conflict, returning = node.args.get('conflict'), node.args.get('returning')
        changes.append({
            'operation': kinds[type(node)], 'cte': cte, 'schema': target.db or None, 'table': target.name,
            'columns': [{'name': name, 'value': None if v is None else text(v),
                         **({'parameters': [], 'sources': []} if v is None else described(v, aliases, only))}
                        for name, v in pairs],
            'where': [{'text': text(f), **described(f, aliases, only)} for f in filters],
            'conflict': {'text': text(conflict), 'parameters': used(conflict)} if conflict is not None else None,
            'rows': rows, 'gives': _selected(returning) if returning is not None else []})
    return changes


def _clauses(parsed):
    from sqlglot import exp
    present = set()
    if parsed.find(exp.CTE):
        present.add('WITH')
    if any(isinstance(s.this, (exp.Select, exp.Union)) for s in parsed.find_all(exp.Subquery)):
        present.add('SUBQUERY')
    for kind, label in ((exp.Join, 'JOIN'), (exp.Where, 'WHERE'), (exp.Group, 'GROUP BY'), (exp.Having, 'HAVING'),
                        (exp.Window, 'WINDOW'), (exp.Union, 'UNION'), (exp.Distinct, 'DISTINCT'),
                        (exp.Order, 'ORDER BY'), (exp.Limit, 'LIMIT'), (exp.Fetch, 'LIMIT')):
        if parsed.find(kind):
            present.add(label)
    if isinstance(parsed, exp.Union):
        present.add('UNION')  # sqlglot 30's Union is a SetOperation; find() looks below the root only in some
    return [label for label in _CLAUSES if label in present]


def _cte_names(parsed):
    from sqlglot import exp
    return [cte.alias_or_name for cte in parsed.find_all(exp.CTE)]


def _named(node, ctes, skip_ctes=False):
    """The table and CTE names read under `node`, in the order the SQL names them, each once."""
    from sqlglot import exp
    seen = []
    for table in node.find_all(exp.Table):
        if skip_ctes and table.find_ancestor(exp.CTE) is not None:
            continue
        if table.name and table.name not in seen and not isinstance(table.this, exp.Func):
            seen.append(table.name)
    return seen


def _ctes(parsed):
    from sqlglot import exp
    names = _cte_names(parsed)
    return [{'name': cte.alias_or_name, 'reads': [n for n in _named(cte.this, names) if n != cte.alias_or_name]}
            for cte in parsed.find_all(exp.CTE)]


def _reads(parsed):
    return _named(parsed, _cte_names(parsed), skip_ctes=True)


def _qualified(parsed, read):
    """`parsed` with its columns qualified by the table (or alias) they come from, as far as that can be told without
    the tables' schemas. sqlglot 30 refuses a result column's alias used in GROUP BY or ORDER BY (`GROUP BY month`)
    with no schema; left unexpanded, the rest is still qualified."""
    from sqlglot import exp
    from sqlglot.optimizer.qualify import qualify
    from sqlglot.optimizer.scope import traverse_scope
    try:
        qualified = qualify(parsed.copy(), dialect=read, validate_qualify_columns=False, identify=False)
    except Exception:
        qualified = qualify(parsed.copy(), dialect=read, validate_qualify_columns=False, identify=False,
                            expand_alias_refs=False)
    # sqlglot 30 leaves even a lone table's columns bare without a schema: they can only be that table's - unless the
    # name is a computed result column's alias (`GROUP BY month`)
    for scope in traverse_scope(qualified):
        sources = list(scope.selected_sources.items())
        if len(sources) != 1 or not isinstance(scope.expression, exp.Select):
            continue
        computed = {p.alias for p in scope.expression.expressions
                    if isinstance(p, exp.Alias) and not isinstance(p.this, exp.Column)}
        for column in scope.columns:
            if not column.table and column.name not in computed:
                column.set('table', exp.to_identifier(sources[0][0]))
    return qualified


def _columns(parsed, read):
    from sqlglot import exp
    from sqlglot.optimizer.scope import traverse_scope
    found = {}
    for scope in traverse_scope(_qualified(parsed, read)):
        for column in scope.columns:
            if not column.name or column.name == '*':
                continue
            source = scope.sources.get(column.table) if column.table else None
            if isinstance(source, exp.Table) and source.name:
                columns = found.setdefault(source.name, [])
                if column.name not in columns:
                    columns.append(column.name)
    return [{'table': table, 'columns': columns} for table, columns in found.items()]


def _outputs(parsed, read, text):
    from sqlglot import exp
    from sqlglot.lineage import lineage
    from sqlglot.optimizer.scope import build_scope
    qualified = _qualified(parsed, read)
    scope = build_scope(qualified)  # qualified once, here: lineage() would qualify the statement again for each column
    first = qualified
    while isinstance(first, (exp.Union, exp.Subquery)):
        first = first.this if isinstance(first, exp.Subquery) else first.left
    if not isinstance(first, exp.Select):
        return []
    outputs = []
    for projection in first.expressions[:_MAX_OUTPUTS]:
        name = projection.alias_or_name
        sources, expression = [], None
        try:
            for node in lineage(name, qualified, schema=None, dialect=read, scope=scope).walk():
                bare = node.expression.unalias() if isinstance(node.expression, exp.Expression) else None
                if expression is None and bare is not None and not isinstance(bare, (exp.Column, exp.Star, exp.Table,
                                                                                     exp.Subquery, exp.Select)):
                    expression = text(bare)
                if node.downstream or not isinstance(node.source, exp.Table) or not node.source.name:
                    continue
                source = f'{node.source.name}.{node.name.split(".")[-1].strip(chr(34))}'
                if source not in sources:
                    sources.append(source)
        except Exception:
            pass  # a column lineage can't follow: its name, with no sources
        outputs.append({'name': name, 'sources': sources, 'expression': expression})
    return outputs
