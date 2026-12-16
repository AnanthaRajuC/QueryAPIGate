"""Spring Data repositories, imported (experimental, new in 0.57): a JPA application's repository interfaces and entity
classes read as Java source, and each query method made a saved query's definition - the step of moving a repository
that generated queries (querygen.py) left to be done by hand.

Generated queries start from the table: its list and a lookup by each index. A repository says more than its table:
the `@Query`s someone wrote, the `findBy...` names Spring Data turns into SQL, their order, their paging. This reads
those from the source, with no Java toolchain (javasource.py reads the declarations), and writes what each method
asked the database for:

- **Native `@Query`s** (`nativeQuery = true`, or `@NativeQuery`): the SQL as written. Its `:name` and `?1` markers
  become parameters, named by `@Param` or the Java parameter, typed from the Java type - and, where the SQL compares a
  column of its one table with the marker (`owner_id = :ownerId`), from the column.
- **Derived queries** (`findBy`, `readBy`, `getBy`, `queryBy`, `searchBy`, `streamBy`, `countBy`, `existsBy`), with
  the keywords Spring Data JPA has for a column - comparisons, `Between`, `In`, `Like` and its kin (the caller's value
  never a wildcard, as Spring escapes it), `IgnoreCase`, `True`/`False`, nulls, `OrderBy`, `First`/`Top`, `Distinct` -
  written against the entity's table and columns: `@Table`, `@Column`, `@Embedded` and `@AttributeOverride`, a
  `@ManyToOne`'s join column for `findByOwnerId`, and Spring Boot's own naming (CamelCaseToUnderscoresNamingStrategy:
  `assetCode` is `asset_code`) where none is given. `naming="standard"` takes names as written, as Hibernate's own
  strategy does.
- **JPQL `@Query`s** in the subset that is one entity's columns - `SELECT a FROM Asset a WHERE a.x = :x AND ...
  ORDER BY ...` - translated with the same mapping.

What isn't one table's columns is reported, never guessed: a join (a path through an association, a JPQL `JOIN`),
a JPQL function, subquery or constructor, SpEL, a write (`@Modifying`, `deleteBy` - a saved query can write, how-to
10, but none is made here, as generate-queries makes none), a default method's Java, a stored procedure. Every method
of every repository gets a line in the report: the query it became, or why it didn't. The CRUD methods a repository
inherits (`findAll`, `findById`) are generate-queries' to make, from the table's keys.

Rows come back as the entity's columns, named (never `*`); a collection of entities with no order of its own pages by
a cursor on the `@Id` (`keyset`), as generated queries do. `names="camel"` serves each column under its field's name.
Nothing is saved: the definitions are a configuration file's `queries`, as generate-queries writes them. With
`check` (the default), each query's tables and columns are looked up in the connection's catalogue (querygen's
describe_table() - only the catalogue is read, never the imported SQL run) and its parameters typed from the columns
it compares; what isn't there is a problem on its method, not an error. PostgreSQL, MySQL, MariaDB and SQLite.
"""
import os
import re
from dataclasses import dataclass, field
from typing import Any

from . import javasource, querygen, sqltools, store, toolnames
from .errors import ApiError
from .javasource import Annotation, ClassLiteral, Concat, Ref, TypeDecl, TypeRef

NAMINGS = ('spring', 'standard')
MAX_SOURCES = 1000
MAX_SOURCE_CHARACTERS = 2_000_000

# Strings, quoted names and comments of a native query as its Java source has it - so before `#{#entityName}` is filled
# in, which MySQL would read as a comment. What these make is checked as any statement is when it is saved.
_COMMENT = r'--(?=[ \t\n]|\Z)[^\n]*|/\*.*?\*/'
_ANSI_LITERAL = rf"'(?:[^']|'')*'|\"(?:[^\"]|\"\")*\"|`(?:[^`]|``)*`|{_COMMENT}"
_BACKSLASH_LITERAL = rf"'(?:[^'\\]|\\.|'')*'|\"(?:[^\"\\]|\\.|\"\")*\"|`(?:[^`]|``)*`|{_COMMENT}"
_REPOSITORY_BASES = frozenset({'Repository', 'CrudRepository', 'ListCrudRepository', 'PagingAndSortingRepository',
                               'ListPagingAndSortingRepository', 'JpaRepository'})
# A query method's parameters that aren't values: QueryAPIGate pages every call itself (?page=, page_size, a cursor)
_PAGING = frozenset({'Pageable', 'Sort', 'Limit', 'ScrollPosition', 'OffsetScrollPosition', 'KeysetScrollPosition'})
_CRUD_READS = frozenset({'findAll', 'findById', 'findAllById', 'count', 'existsById', 'getById', 'getReferenceById',
                         'getOne'})
_CRUD_WRITES = frozenset({'save', 'saveAll', 'saveAndFlush', 'saveAllAndFlush', 'delete', 'deleteById', 'deleteAll',
                          'deleteAllById', 'deleteAllInBatch', 'deleteAllByIdInBatch', 'deleteInBatch', 'flush'})
_MANY = frozenset({'List', 'Collection', 'Iterable', 'Set', 'SortedSet', 'Stream', 'Slice', 'Page', 'Window',
                   'Streamable'})
_WRAPPERS = frozenset({'Optional', 'Future', 'CompletableFuture', 'ListenableFuture'})
_COLLECTION_PARAMS = frozenset({'List', 'Collection', 'Iterable', 'Set', 'SortedSet', 'ArrayList', 'HashSet',
                                'LinkedHashSet', 'TreeSet'})

_TIME = r'[0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]{1,9})?)?'
_JAVA_TYPES: dict[str, dict[str, Any]] = {
    **{name: {'type': 'int'} for name in ('long', 'Long', 'int', 'Integer', 'short', 'Short', 'byte', 'Byte',
                                          'BigInteger', 'AtomicLong', 'AtomicInteger')},
    **{name: {'type': 'float'} for name in ('double', 'Double', 'float', 'Float')},
    **{name: {'type': 'bool'} for name in ('boolean', 'Boolean')},
    **{name: {'type': 'str'} for name in ('String', 'char', 'Character', 'CharSequence')},
    'BigDecimal': {'type': 'str', 'pattern': querygen._DECIMAL, 'example': '0'},
    'LocalDate': {'type': 'str', 'pattern': querygen._DATE, 'example': '2026-01-01'},
    **{name: {'type': 'str', 'pattern': querygen._TIMESTAMP, 'example': '2026-01-01 00:00:00'}
       for name in ('LocalDateTime', 'Date', 'Timestamp', 'Calendar')},
    **{name: {'type': 'str', 'pattern': querygen._TIMESTAMPTZ, 'example': '2026-01-01T00:00:00Z'}
       for name in ('Instant', 'OffsetDateTime', 'ZonedDateTime')},
    **{name: {'type': 'str', 'pattern': _TIME, 'example': '00:00:00'} for name in ('LocalTime', 'Time')},
    'UUID': {'type': 'str', 'pattern': querygen._UUID, 'example': '00000000-0000-0000-0000-000000000000'},
}

# Spring Data's derived-query keywords (Part.Type), in the order it tries them: the first a part ends with is its own.
_KEYWORDS = (
    ('is_not_null', ('IsNotNull', 'NotNull')), ('is_null', ('IsNull', 'Null')), ('between', ('IsBetween', 'Between')),
    ('lt', ('IsLessThan', 'LessThan')), ('lte', ('IsLessThanEqual', 'LessThanEqual')),
    ('gt', ('IsGreaterThan', 'GreaterThan')), ('gte', ('IsGreaterThanEqual', 'GreaterThanEqual')),
    ('lt', ('IsBefore', 'Before')), ('gt', ('IsAfter', 'After')), ('not_like', ('IsNotLike', 'NotLike')),
    ('like', ('IsLike', 'Like')), ('starting', ('IsStartingWith', 'StartingWith', 'StartsWith')),
    ('ending', ('IsEndingWith', 'EndingWith', 'EndsWith')), ('not_empty', ('IsNotEmpty', 'NotEmpty')),
    ('empty', ('IsEmpty', 'Empty')), ('not_containing', ('IsNotContaining', 'NotContaining', 'NotContains')),
    ('containing', ('IsContaining', 'Containing', 'Contains')), ('not_in', ('IsNotIn', 'NotIn')),
    ('in', ('IsIn', 'In')), ('near', ('IsNear', 'Near')), ('within', ('IsWithin', 'Within')),
    ('regex', ('MatchesRegex', 'Matches', 'Regex')), ('exists', ('Exists',)), ('true', ('IsTrue', 'True')),
    ('false', ('IsFalse', 'False')), ('ne', ('IsNot', 'Not')), ('eq', ('Is', 'Equals')),
)
_NO_ARGUMENT = frozenset({'is_null', 'is_not_null', 'true', 'false'})
_UNSUPPORTED_KEYWORDS = {'empty': 'IsEmpty (a collection - a join)', 'not_empty': 'IsNotEmpty (a collection - a join)',
                         'near': 'Near (geospatial)', 'within': 'Within (geospatial)', 'regex': 'Regex (no portable '
                         'SQL)', 'exists': 'Exists'}
_COMPARISONS = {'eq': '=', 'ne': '<>', 'lt': '<', 'lte': '<=', 'gt': '>', 'gte': '>='}
_DERIVED = re.compile(r'^(find|read|get|query|search|stream|count|exists|delete|remove)([A-Z]\w*?)??By(.*)$')
_LIKE_ESCAPE = '!'


class _Skip(Exception):
    """A method that isn't imported, and why - the message completes "skipped: ..."."""


# ---- Naming ----

def physical(name, naming='spring'):
    """A table or column name as Spring Boot's CamelCaseToUnderscoresNamingStrategy makes it - an underscore before an
    upper-case letter between lower-case ones (or digits), dots as underscores, all lower case: assetCode is
    asset_code, URLPath is urlpath. `standard`: as written. A quoted name (`"Order"`, `` `Order` ``) is kept."""
    if len(name) > 1 and name[0] in '"`' and name[-1] == name[0]:
        return name[1:-1]
    if naming == 'standard':
        return name
    chars = name.replace('.', '_')
    out = []
    for i, char in enumerate(chars):
        if 0 < i < len(chars) - 1 and char.isupper() and (chars[i - 1].islower() or chars[i - 1].isdigit()) \
                and (chars[i + 1].islower() or chars[i + 1].isdigit()):
            out.append('_')
        out.append(char)
    return ''.join(out).lower()


def _uncapitalize(text):
    return text[:1].lower() + text[1:]


def _property_of_getter(name):
    """getAssetCode -> assetCode, isDeleted -> deleted, getURL -> URL (java.beans.Introspector's rule)."""
    for prefix in ('get', 'is'):
        if name.startswith(prefix) and name[len(prefix):][:1].isupper():
            rest = name[len(prefix):]
            return rest if len(rest) > 1 and rest[1].isupper() else _uncapitalize(rest)
    return None


# ---- The model the sources describe ----

@dataclass
class _Prop:
    name: str
    type: TypeRef
    kind: str                       # basic, embedded, to_one, many, skip
    column: str | None = None
    rule: dict | None = None
    sub: dict = field(default_factory=dict)
    target: str | None = None
    join: Annotation | None = None
    id: bool = False
    why: str | None = None


@dataclass
class _Entity:
    decl: TypeDecl
    jpql: str
    table: str
    schema: str | None
    props: dict
    problem: str | None = None


@dataclass
class _Column:
    name: str                       # in the table
    label: str                      # the property path, as Java names it: owner.id
    alias: str                      # its result name with names="camel": the field's name
    rule: dict | None               # what the entity's Java type says
    java: str


def _list_rule(base):
    if base is None or base.get('type') not in ('int', 'float', 'str'):
        return None
    """A list parameter for IN: each item held to the rules a single value would be."""
    if base is None or base.get('type') not in ('int', 'float', 'str'):
        return None
    rule = {'type': 'list', 'items': base['type']}
    rule.update({k: base[k] for k in ('enum', 'min', 'max', 'min_length', 'max_length', 'pattern') if k in base})
    if 'example' in base:  # what a plan check binds - a UUID column refuses its plain 'x'
        rule['example'] = [base['example']]
    return rule


_MAX_CONSTANT = 100_000  # characters of a @Query's text: constants of constants can double it at every level


class _Sources:
    """Every declaration in the sources, the entities and enums among them, and the constants a @Query may name."""

    def __init__(self, sources, naming, notes) -> None:
        self.naming, self.notes, self.types = naming, notes, []
        for source in sources:
            try:
                self.types += javasource.all_types(javasource.parse(source['text'], source['name']))
            except javasource.JavaSyntaxError as error:
                notes.append(f"{source['name']}: not read - line {error.line}: {error.reason}")
        self.by_name: dict[str, list[TypeDecl]] = {}
        for decl in self.types:
            self.by_name.setdefault(decl.name, []).append(decl)
        self.enums = {decl.name: decl.constants for decl in self.types if decl.kind == 'enum'}
        self._entities: dict[int, _Entity] = {}
        self._constants: dict[int, str] = {}  # by the field: a constant of constants is worked out once

    def find(self, name, context=None):
        """The declaration a type name means where `context` names it: a qualified name, else the one in the same
        package or imported, else the only one by that name."""
        simple = name.rsplit('.', 1)[-1]
        found = self.by_name.get(simple, [])
        if '.' in name:
            exact = [d for d in found if d.qualified == name or d.qualified.endswith('.' + name)]
            return exact[0] if exact else None
        if len(found) > 1 and context is not None:
            near = [d for d in found if d.package == context.package or d.qualified in context.imports
                    or f'{d.package}.*' in context.imports]
            if len(near) == 1:
                return near[0]
        return found[0] if len(found) == 1 else None

    def constant(self, value, context, depth=0):
        """A @Query's text: a string, or constants and strings joined by +, resolved."""
        if isinstance(value, str):
            return value
        if isinstance(value, Concat):
            text = ''
            for part in value.parts:
                text += self.constant(part, context, depth)
                if len(text) > _MAX_CONSTANT:
                    raise _Skip(f'its query is longer than {_MAX_CONSTANT:,} characters')
            return text
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return str(value)
        if isinstance(value, Ref) and depth < 20:
            owner_name, _, simple = value.name.rpartition('.')
            owners = []
            if owner_name:
                owner = self.find(owner_name, context)
                owners = [owner] if owner else []
            else:
                decl = context
                while decl is not None:
                    owners.append(decl)
                    decl = decl.outer
                owners += [d for d in self.types if d not in owners]
            for owner in owners:
                found = next((f for f in owner.fields if f.name == simple and f.value is not None
                              and (owner.kind == 'interface' or {'static', 'final'} <= f.modifiers)), None)
                if found is not None:
                    if id(found) not in self._constants:
                        self._constants[id(found)] = self.constant(found.value, owner, depth + 1)
                    return self._constants[id(found)]
            raise _Skip(f'its query names {value.name}, a constant not found among the sources')
        raise _Skip("its query isn't text this importer can read (a constant expression it can't evaluate)")

    # -- entities --
    def entity(self, decl):
        if id(decl) not in self._entities:
            self._entities[id(decl)] = self._entity(decl)
        return self._entities[id(decl)]

    def entities(self):
        return [self.entity(d) for d in self.types if d.annotation('Entity')]

    def _entity(self, decl):
        named = decl.annotation('Entity').get('name') if decl.annotation('Entity') else None
        jpql = named if isinstance(named, str) and named else decl.name
        table_annotation = decl.annotation('Table')
        table = table_annotation.get('name') if table_annotation else None
        schema = table_annotation.get('schema') if table_annotation else None
        entity = _Entity(decl, jpql, physical(table if isinstance(table, str) and table else jpql, self.naming),
                         physical(schema, self.naming) if isinstance(schema, str) and schema else None, {})
        chain, parent, seen = [decl], decl, {id(decl)}
        while parent.extends and parent.kind == 'class':
            base = parent.extends[0]
            found = self.find(base.name, parent)
            if found is None:
                if base.simple in ('AbstractPersistable', 'AbstractAuditable'):  # Spring Data's: an @Id named id
                    id_type = base.args[0] if base.args and base.args[0] is not None else TypeRef('Long')
                    entity.props['id'] = _Prop('id', id_type, 'basic', physical('id', self.naming),
                                               self.java_rule(id_type), id=True)
                    if base.simple == 'AbstractAuditable':
                        entity.problem = (f'{decl.name} extends AbstractAuditable, whose audit columns this importer '
                                          "doesn't map")
                else:
                    entity.problem = (f'{decl.name} extends {base.simple}, which is not among the sources - its '
                                      'columns (often the @Id) are not known')
                break
            if found.annotation('Entity'):
                entity.problem = (f'{decl.name} extends the entity {found.name}: its table depends on the inheritance '
                                  'strategy, which this importer does not map')
                break
            if id(found) in seen or not found.annotation('MappedSuperclass'):
                break
            seen.add(id(found))
            chain.append(found)
            parent = found
        for part in reversed(chain):
            entity.props.update(self.props(part, {}))
        return entity

    def java_rule(self, type_ref, enumerated=None, temporal=None):
        """What a value of this Java type is as a parameter, or None for one that can't be one."""
        if type_ref is None or type_ref.dims:
            return None
        simple = type_ref.simple
        if simple in self.enums or enumerated:
            values = self.enums.get(simple)
            if enumerated == 'STRING':
                return {'type': 'str', 'enum': list(values)} if values else {'type': 'str'}
            return {'type': 'int', 'min': 0, 'max': len(values) - 1} if values else {'type': 'int', 'min': 0}
        if simple == 'Date' and (type_ref.name == 'java.sql.Date' or temporal == 'DATE'):
            simple = 'LocalDate'
        elif temporal == 'TIME':
            simple = 'LocalTime'
        rule = _JAVA_TYPES.get(simple)
        return dict(rule) if rule else None

    def props(self, decl, overrides):
        """A class's persistent properties, in declaration order. `overrides`: @AttributeOverride column names, by
        property path."""
        out = {}
        for member in decl.fields:
            if {'static', 'transient'} & member.modifiers or member.annotation('Transient'):
                continue
            name, ftype = member.name, member.type
            if member.annotation('Formula'):
                out[name] = _Prop(name, ftype, 'skip', why=f'{name} is a @Formula - computed, not a column')
                continue
            if member.annotation('OneToMany', 'ManyToMany', 'ElementCollection'):
                out[name] = _Prop(name, ftype, 'many', why=f'{name} is a collection - a join')
                continue
            to_one = member.annotation('ManyToOne', 'OneToOne')
            if to_one:
                if to_one.get('mappedBy'):
                    out[name] = _Prop(name, ftype, 'many', why=f"{name} is the inverse side of a one-to-one, with no "
                                                                'column of its own - a join')
                elif member.annotation('JoinColumns') or member.annotation('MapsId'):
                    out[name] = _Prop(name, ftype, 'skip', why=f'{name} has a composite or shared join column')
                else:
                    target = to_one.get('targetEntity')
                    out[name] = _Prop(name, ftype, 'to_one',
                                      target=target.name if isinstance(target, ClassLiteral) else ftype.name,
                                      join=member.annotation('JoinColumn'))
                continue
            embeddable = self.find(ftype.name, decl)
            if member.annotation('Embedded', 'EmbeddedId') or (embeddable and embeddable.annotation('Embeddable')):
                if embeddable is None:
                    out[name] = _Prop(name, ftype, 'skip', why=f'{name} embeds {ftype.simple}, which is not among the '
                                                                'sources')
                    continue
                own = dict(_overrides(member))
                own.update({k[len(name) + 1:]: v for k, v in overrides.items() if k.startswith(name + '.')})
                out[name] = _Prop(name, ftype, 'embedded', sub=self.props(embeddable, own),
                                  id=bool(member.annotation('EmbeddedId')))
                continue
            column = member.annotation('Column')
            given = column.get('name') if column else None
            explicit = overrides.get(name) or (given if isinstance(given, str) and given else None)
            enumerated = member.annotation('Enumerated')
            enum_type = None
            if enumerated:
                value = enumerated.get('value')
                enum_type = value.simple if isinstance(value, Ref) else 'ORDINAL'
            temporal = member.annotation('Temporal')
            temporal_type = temporal.get('value').simple if temporal and isinstance(temporal.get('value'), Ref) \
                else None
            rule = None if member.annotation('Convert', 'Lob', 'JdbcTypeCode', 'Type') else \
                self.java_rule(ftype, enum_type, temporal_type)
            out[name] = _Prop(name, ftype, 'basic', physical(explicit or name, self.naming), rule,
                              id=bool(member.annotation('Id')))
        return out

    def join_column(self, prop):
        """A to-one property's join column, and the target's property it holds - or a reason it has none."""
        target = self.find(prop.target) if prop.target else None
        target_entity = self.entity(target) if target is not None and target.annotation('Entity') else None
        ids = [p for p in target_entity.props.values() if p.id] if target_entity else []
        if target_entity is not None and (len(ids) != 1 or ids[0].kind != 'basic'):
            raise _Skip(f"{prop.name}'s entity {target_entity.decl.name} has no single @Id column to join on")
        target_id = ids[0] if ids else None
        name = prop.join.get('name') if prop.join else None
        if isinstance(name, str) and name:
            return physical(name, self.naming), target_id
        logical = target_id.name if target_id else 'id'
        if target_id is not None:
            id_column = next((f.annotation('Column') for f in _fields_named(target_entity.decl, target_id.name)), None)
            given = id_column.get('name') if id_column else None
            logical = given if isinstance(given, str) and given else target_id.name
        return physical(f'{prop.name}_{logical}', self.naming), target_id


def _fields_named(decl, name):
    return [f for f in decl.fields if f.name == name]


def _overrides(member):
    found = {}
    annotations = [a for a in member.annotations if a.name == 'AttributeOverride']
    for group in (a for a in member.annotations if a.name == 'AttributeOverrides'):
        value = group.get('value')
        annotations += [v for v in (value if isinstance(value, list) else [value]) if isinstance(v, Annotation)]
    for annotation in annotations:
        column = annotation.get('column')
        if isinstance(annotation.get('name'), str) and isinstance(column, Annotation) and \
                isinstance(column.get('name'), str):
            found[annotation.get('name')] = column.get('name')
    return found


# ---- The connection's catalogue ----

class _Catalogue:
    """Tables looked up once each, through querygen.describe_table() - the catalogue only."""

    def __init__(self, connection_name, dialect, enabled, notes):
        self.connection_name, self.dialect, self.notes = connection_name, dialect, notes
        self.enabled, self.tables = enabled, {}

    def table(self, schema, name):
        """The table, False when it isn't there, None when not checked."""
        if not self.enabled:
            return None
        key = (schema or '', name)
        if key not in self.tables:
            try:
                self.tables[key] = querygen.describe_table(self.connection_name, self.dialect, name, schema)
            except ApiError as error:
                if error.code != 'table_not_found':
                    self.enabled = False
                    self.notes.append(f'Not checked against {self.connection_name}: {error.message}')
                    return None
                self.tables[key] = False
        return self.tables[key]

    def column(self, table, name):
        if not table:
            return None
        exact = next((c for c in table['columns'] if c['name'] == name), None)
        if exact or self.dialect == 'postgres':  # PostgreSQL's quoted names are case-sensitive; the others' aren't
            return exact
        return next((c for c in table['columns'] if c['name'].lower() == name.lower()), None)


# ---- One method, imported ----

class _Query:
    """What one method's query is being made of: its parameters, the columns it reads, what to say about it."""

    def __init__(self, importer, repo, method) -> None:
        self.importer, self.repo, self.method = importer, repo, method
        self.params: dict[str, dict] = {}
        self.names: dict[int, str] = {}
        self.notes: list[str] = []
        self.problems: list[str] = []
        self.values = [p for p in method.params if p.type.simple not in _PAGING]

    def java_name(self, param):
        annotation = next((a for a in param.annotations if a.name == 'Param'), None)
        value = annotation.get('value') if annotation else None
        return value if isinstance(value, str) and value else param.name

    def bind(self, param, rule, description):
        """The :name a Java parameter is bound as - once, however often the SQL uses it."""
        if id(param) in self.names:
            return ':' + self.names[id(param)]
        java = self.java_name(param)
        name = re.sub(r'\W', '_', java).strip('_') or 'value'
        name = '_' + name if name[0].isdigit() else name
        if toolnames.reserved_parameter(name) or name == 'cursor':
            renamed = name.lstrip('_') + 'Value'
            self.notes.append(f'parameter {java} is {renamed}: {name} is kept for the arguments that control a call')
            name = renamed
        while name in self.params:
            name += '_'
        if rule is None:
            raise _Skip(f'parameter {java} is a {param.type}, which this importer cannot type as a parameter')
        self.params[name] = {**rule, 'description': description}
        self.names[id(param)] = name
        return ':' + name

    def typed(self, entity, column, param, mode='value'):
        """A parameter compared with `column`: typed from the database's column when it was checked, else from the
        entity's field, else from the parameter's own Java type. `mode`: value, like (part of a text) or list."""
        importer = self.importer
        table = importer.catalogue.table(importer.schema_of(entity), entity.table)
        found = importer.catalogue.column(table, column.name)
        db_rule = querygen.parameter_rule(found, importer.dialect) if found else None
        java_param_rule = importer.sources.java_rule(_element(param.type) if mode == 'list' else param.type)
        rule = _merged(column.rule or java_param_rule, db_rule)
        if db_rule and column.rule and db_rule['type'] != column.rule['type']:
            self.notes.append(f"{column.label}: the entity says {column.java}, the column is {found['type']} - typed "
                              'from the column')
        shown = f"{querygen._shown(importer.schema_of(entity), entity.table)}.{column.name}"
        description = f"{shown} ({found['type']})" if found else f'{shown} ({column.java} {column.label})'
        if mode == 'list':
            if _element(param.type) is None:
                raise _Skip(f'parameter {param.name} is compared with IN, but is a {param.type}, not a collection')
            rule = _list_rule(rule)
            if rule is None:
                raise _Skip(f'parameter {param.name}: a list of {_element(param.type)} is not a list parameter '
                            '(items are int, float or str)')
        elif _element(param.type) is not None and param.type.simple != 'String':
            raise _Skip(f'parameter {param.name} is a {param.type} - a collection is compared with In, not '
                        'equality')
        elif mode == 'like':
            rule = {'type': 'str', **({'max_length': rule['max_length']} if rule and 'max_length' in rule else {})}
        return self.bind(param, rule, description)


def _merged(java, db):
    """A parameter's rule: the column's, where the database says - its type, its length, an enum's values - and what
    the Java adds where they agree on the type: an enum's constants for a VARCHAR, a date's pattern for SQLite's
    TEXT. Where they disagree, the column's alone."""
    if db is None:
        return java
    if java is None or java['type'] != db['type']:
        return db
    return {**java, **db}


def _element(type_ref):
    if type_ref is None:
        return None
    if type_ref.dims:
        return TypeRef(type_ref.name, type_ref.args, type_ref.dims - 1)
    if type_ref.simple in _COLLECTION_PARAMS and type_ref.args and type_ref.args[0] is not None:
        return type_ref.args[0]
    return None


def _unwrap(type_ref):
    """(how many rows, the row's type): one, many or none (void)."""
    while type_ref is not None and type_ref.simple in _WRAPPERS and type_ref.args:
        type_ref = type_ref.args[0]
    if type_ref is None or type_ref.name == 'void':
        return 'none', None
    if type_ref.dims and type_ref.name not in ('byte', 'Byte', 'char'):
        return 'many', TypeRef(type_ref.name, type_ref.args, type_ref.dims - 1)
    if type_ref.simple in _MANY:
        return 'many', type_ref.args[0] if type_ref.args else None
    return 'one', type_ref


class _Importer:
    def __init__(self, connection_name, dialect, sources, names, prefix, collection, schema, naming, check) -> None:
        self.connection_name, self.dialect, self.names = connection_name, dialect, names
        self.prefix, self.collection, self.schema = prefix, collection, schema
        self.notes: list[str] = []
        self.sources = _Sources(sources, naming, self.notes)
        self.catalogue = _Catalogue(connection_name, dialect, check, self.notes)
        self.queries: list[dict] = []
        self.methods: list[dict] = []
        self.used_names: set[str] = set()

    def quote(self, identifier):
        return querygen._quote(identifier, self.dialect)

    def schema_of(self, entity):
        return None if self.dialect == 'sqlite' else entity.schema or self.schema

    def table_sql(self, entity):
        schema = self.schema_of(entity)
        return (self.quote(schema) + '.' if schema else '') + self.quote(entity.table)

    def boolean(self, value):
        if self.dialect == 'postgres':
            return 'TRUE' if value else 'FALSE'
        return '1' if value else '0'

    def concat(self, *parts):
        return f"CONCAT({', '.join(parts)})" if self.dialect == 'mysql' else ' || '.join(parts)

    # -- repositories --
    def repositories(self):
        """(interface, its entity's declaration or None, the entity's name) for each repository in the sources."""
        found = []
        for decl in self.sources.types:
            if decl.kind != 'interface':
                continue
            definition = decl.annotation('RepositoryDefinition')
            if definition is not None:
                domain = definition.get('domainClass')
                found.append((decl, domain.name if isinstance(domain, ClassLiteral) else None))
                continue
            entity_name = self.entity_type(decl, {}, 0)
            if entity_name is not False:
                found.append((decl, entity_name))
        return found

    def entity_type(self, decl, bindings, depth):
        """The entity a repository interface is for: its name, None when unknown, False when it isn't a repository."""
        if depth > 10:
            return False
        for base in decl.extends:
            args = [bindings.get(a.name, a.name) if a is not None else None for a in base.args]
            if base.simple in _REPOSITORY_BASES:
                return args[0] if args else None
            parent = self.sources.find(base.name, decl)
            if parent is not None and parent.kind == 'interface':
                found = self.entity_type(parent, dict(zip(parent.type_params, args, strict=False)), depth + 1)
                if found is not False:
                    return found
        return False

    def run(self):
        repositories = self.repositories()
        if not repositories:
            raise ApiError('No Spring Data repository in the sources: an interface extending JpaRepository, '
                           'CrudRepository, ListCrudRepository, PagingAndSortingRepository or Repository<Entity, ID>',
                           code='invalid_body')
        for decl, entity_name in repositories:
            base = decl.annotation('NoRepositoryBean') is not None
            entity_decl = self.sources.find(entity_name, decl) if entity_name else None
            for method in decl.methods:
                self.method(decl, method, entity_name, entity_decl, base)
        self.notes.append('The CRUD methods a repository inherits (findAll, findById, ...) are not imported: '
                          "generate-queries makes each table's list and its lookups by key")
        return {'queries': self.queries, 'methods': self.methods, 'notes': self.notes}

    def method(self, repo, method, entity_name, entity_decl, base) -> None:
        signature = f"{method.returns} {method.name}({', '.join(f'{p.type} {p.name}' for p in method.params)})"
        entry: dict[str, Any] = {'repository': repo.name, 'method': method.name, 'signature': signature,
                                 'kind': 'other', 'status': 'skipped', 'query': None, 'reason': None, 'notes': [],
                                 'problems': []}
        self.methods.append(entry)
        query = _Query(self, repo, method)
        try:
            entity = self.entity_for(entity_name, entity_decl)
            if base:
                raise _Skip('declared on a @NoRepositoryBean base, which has no entity of its own - declare it on the '
                            'repository to import it')
            definition = self.definition(repo, method, entity, query, entry)
        except _Skip as skip:
            entry['reason'] = str(skip)
            entry['notes'] = query.notes
            return
        name = querygen._query_name(self.prefix + _repository_part(repo.name), method.name)
        if name in self.used_names:
            n = 2
            while f'{name}_{n}' in self.used_names:
                n += 1
            name = f'{name}_{n}'
        self.used_names.add(name)
        summary = method.doc or f'{repo.name}.{method.name}'
        description = f'{summary} ({repo.name}.{method.name})' if method.doc else summary
        out = {'name': name, 'connection_name': self.connection_name, 'description': description[:500],
               'sql': definition['sql']}
        if query.params:
            out['parameters'] = query.params
        for key in ('keyset', 'columns'):
            if definition.get(key):
                out[key] = definition[key]
        if self.collection:
            out['collection'] = self.collection
        self.queries.append(out)
        entry.update(status='imported', query=name, notes=query.notes, problems=query.problems)

    def entity_for(self, entity_name, entity_decl):
        if entity_decl is None or not entity_decl.annotation('Entity'):
            return None
        return self.sources.entity(entity_decl)

    def needs(self, entity, entity_name):
        if entity is None:
            raise _Skip(f'its entity {entity_name or "(unknown)"} is not among the sources - add its @Entity class'
                        if not entity_name or not self.sources.find(entity_name)
                        else f'{entity_name} is not an @Entity')
        if entity.problem:
            raise _Skip(entity.problem)
        return entity

    def definition(self, repo, method, entity, query, entry):
        if method.has_body:
            raise _Skip(('a static' if 'static' in method.modifiers else 'a default') + ' method: its body is Java, '
                        'not a query')
        if method.annotation('Procedure'):
            raise _Skip('it calls a stored procedure (@Procedure) - write the call by hand')
        if method.type_params and any(p.type.simple == 'Class' for p in method.params):
            raise _Skip('a dynamic projection (Class<T>): what it returns is chosen by the caller')
        annotation = method.annotation('Query', 'NativeQuery')
        modifying = method.annotation('Modifying') is not None
        if method.annotation('EntityGraph'):
            query.notes.append('@EntityGraph: the associations it fetches are not in the result - its rows are the '
                               "entity's own columns")
        if annotation is not None:
            text = annotation.get('value')
            if text is None and isinstance(annotation.get('name'), str):
                raise _Skip(f"a named query ({annotation.get('name')}): its text is not in the repository")
            sql = self.sources.constant(text, repo).strip()
            if annotation.get('countQuery') or annotation.get('countName'):
                query.notes.append('its countQuery is not imported: a call pages without a total')
            native = annotation.name == 'NativeQuery' or annotation.get('nativeQuery') is True
            entry['kind'] = 'native' if native else 'jpql'
            # JPQL may start at FROM; it writes only with UPDATE, DELETE or INSERT
            writes = not sqltools.is_read_only(sql, self.dialect) if native else \
                sqltools.first_keyword(sql) in ('update', 'delete', 'insert')
            if modifying or writes:
                raise _Skip('it writes (@Modifying, INSERT/UPDATE/DELETE): a saved query can write (how-to 10), but '
                            'the importer makes reads only - write it by hand')
            if native:
                return self.native(sql, method, query)
            return _Jpql(self, sql, method, query).definition()
        if method.name in _CRUD_READS:
            raise _Skip("a CRUD method: generate-queries makes the table's list and its lookups by key")
        if method.name in _CRUD_WRITES:
            raise _Skip('a CRUD write: the importer makes reads only')
        match = _DERIVED.match(method.name)
        if match is None:
            raise _Skip('neither a @Query nor a name Spring Data derives a query from (findBy..., countBy..., '
                        "existsBy...) - a custom implementation's, which is Java")
        entry['kind'] = 'derived'
        verb, subject, predicate = match.group(1), match.group(2) or '', match.group(3)
        if verb in ('delete', 'remove'):
            raise _Skip(f'{verb}By deletes: a saved query can write (how-to 10), but the importer makes reads only')
        entity = self.needs(entity, self.entity_name_of(repo))
        return _Derived(self, entity, method, query, verb, subject, predicate).definition()

    def entity_name_of(self, repo):
        definition = repo.annotation('RepositoryDefinition')
        if definition is not None and isinstance(definition.get('domainClass'), ClassLiteral):
            return definition.get('domainClass').name
        found = self.entity_type(repo, {}, 0)
        return found or None

    # -- what a query selects --
    def columns_of(self, entity):
        """Every column of the entity, in its fields' order: basic fields, an embedded value's, a to-one's join
        column."""
        out = []

        def walk(props, prefix):
            for prop in props.values():
                if prop.kind == 'basic':
                    out.append(_Column(prop.column, prefix + prop.name, prop.name, prop.rule, str(prop.type)))
                elif prop.kind == 'embedded':
                    walk(prop.sub, prefix + prop.name + '.')
                elif prop.kind == 'to_one':
                    try:
                        column, target_id = self.sources.join_column(prop)
                    except _Skip:
                        continue
                    out.append(_Column(column, f'{prefix}{prop.name}.{target_id.name if target_id else "id"}',
                                       querygen.camel(column), target_id.rule if target_id else None,
                                       str(target_id.type) if target_id else 'id'))
        walk(entity.props, '')
        return out

    def select_list(self, entity, columns, query):
        """`col AS alias, ...` - aliases with names="camel" - and the result names, and MySQL's BIT(1) booleans
        described."""
        aliases, selected, doc = {}, [], {}
        taken = [c.alias for c in columns]
        table = self.catalogue.table(self.schema_of(entity), entity.table)
        for column in columns:
            if self.names == 'camel':
                alias = column.alias if taken.count(column.alias) == 1 else querygen.camel(column.name)
            else:
                alias = column.name
            aliases[column.label] = alias
            quoted = self.quote(column.name)
            selected.append(quoted if alias == column.name else f'{quoted} AS {self.quote(alias)}')
            found = self.catalogue.column(table, column.name)
            if found and querygen._boolean_bits(found, self.dialect):
                doc[alias] = f"{column.name} {found['type'].upper()}: a boolean, served as 1 or 0"
        self.check(entity, columns, query)
        return selected, aliases, doc

    def check(self, entity, columns, query):
        """A problem on the method for a table or a column the connection doesn't have."""
        table = self.catalogue.table(self.schema_of(entity), entity.table)
        shown = querygen._shown(self.schema_of(entity), entity.table)
        if table is False:
            problem = f'{self.connection_name} has no table {shown} (entity {entity.decl.name})'
            if problem not in query.problems:
                query.problems.append(problem)
            return
        for column in columns:
            if table and self.catalogue.column(table, column.name) is None:
                problem = f'{shown} has no column {column.name} ({entity.decl.name}.{column.label})'
                if problem not in query.problems:
                    query.problems.append(problem)

    def keyset(self, entity, aliases):
        """A cursor on the @Id - when every id column is in the result."""
        ids = []
        for prop in entity.props.values():
            if prop.id and prop.kind == 'basic':
                ids.append(prop.name)
            elif prop.id and prop.kind == 'embedded':
                ids += [f'{prop.name}.{p.name}' for p in prop.sub.values() if p.kind == 'basic']
        if not ids or len(ids) > 4 or any(i not in aliases for i in ids):
            return None
        return ['"' + aliases[i].replace('"', '""') + '"' for i in ids]

    # -- native queries --
    def native(self, sql, method, query):
        literal = _BACKSLASH_LITERAL if self.dialect in sqltools.BACKSLASH_ESCAPE_DIALECTS else _ANSI_LITERAL
        marker = re.compile(rf'(?P<skip>{literal}|::)|(?P<spel>[:?]?#\{{)|:(?P<name>[A-Za-z_]\w*)|\?(?P<pos>\d+)'
                            r'|(?P<bare>\?)', re.S)
        by_name = {query.java_name(p): p for p in query.values}
        masked = _masked(sql, self.dialect)
        tables = _tables_named(masked)
        pieces, position, compared = [], 0, []
        for match in marker.finditer(sql):
            if match.group('skip'):
                continue
            if match.group('spel'):
                raise _Skip('its query uses SpEL (#{...}), which is Java evaluated at run time')
            if match.group('bare'):
                raise _Skip('its query has a bare ? - a JDBC marker or a PostgreSQL JSON operator; number it (?1) or '
                            'name it (:name)')
            if match.group('name'):
                param = by_name.get(match.group('name'))
                if param is None:
                    raise _Skip(f":{match.group('name')} names no parameter of the method (@Param or its name)")
            else:
                index = int(match.group('pos'))
                if not 1 <= index <= len(query.values):
                    raise _Skip(f"?{index} names no parameter of the method (it has {len(query.values)})")
                param = query.values[index - 1]
            before = masked[:match.start()]
            in_list = re.search(r'\bIN\s*$', before, re.I) is not None
            in_parens = re.search(r'\bIN\s*\(\s*$', before, re.I) is not None
            listed = in_list or in_parens or _element(param.type) is not None and param.type.simple != 'String'
            target = re.search(r'([A-Za-z_][\w$]*|"[^"]+"|`[^`]+`)\s*(=|<>|!=|<=|>=|<|>|\bLIKE|\bIN\s*\(?)\s*$',
                               before, re.I)
            column = target.group(1).strip('"`') if target else None
            mode = 'list' if listed else 'like' if target and target.group(2).upper() == 'LIKE' else 'value'
            compared.append((param, column, mode))
            pieces.append(sql[position:match.start()])
            name = self.native_bind(query, param, column, mode, tables)
            pieces.append(f'({name})' if in_list else name)
            position = match.end()
        pieces.append(sql[position:])
        rewritten = ''.join(pieces)
        if re.search(r'\{\w+\}', rewritten):
            raise _Skip('its query has {name} in it, which QueryAPIGate reads as a text placeholder')
        unused = [query.java_name(p) for p in query.values if id(p) not in query.names]
        if unused:
            query.notes.append(f"parameter(s) {', '.join(unused)} not in its query")
        self.check_tables(tables, query)
        if any(p.type.simple in ('Pageable', 'Sort') for p in method.params):
            query.notes.append('Pageable/Sort: pages with ?page= and page_size; the order is its SQL\'s')
        return {'sql': rewritten}

    def native_bind(self, query, param, column, mode, tables):
        """A native query's parameter: typed from the column it is compared with, when its query reads one table
        that has it."""
        found = None
        if column and len(tables) == 1:
            schema, table_name = tables[0]
            table = self.catalogue.table(schema or self.schema, table_name)
            found = self.catalogue.column(table, column)
        java_rule = self.sources.java_rule(_element(param.type) if mode == 'list' else param.type)
        rule = _merged(java_rule, querygen.parameter_rule(found, self.dialect) if found else None)
        if mode == 'list':
            if _element(param.type) is None:
                raise _Skip(f'parameter {param.name} is used with IN but is a {param.type}, not a collection')
            rule = _list_rule(rule)
        elif mode == 'like':
            rule = {'type': 'str', **({'max_length': rule['max_length']} if rule and 'max_length' in rule else {})}
        description = f"{tables[0][1]}.{found['name']} ({found['type']})" if found else \
            f'{param.type} {param.name}'
        return query.bind(param, rule, description)

    def check_tables(self, tables, query):
        for schema, name in tables:
            if self.catalogue.table(schema or self.schema, name) is False:
                problem = f'{self.connection_name} has no table {querygen._shown(schema or self.schema, name)}'
                if problem not in query.problems:
                    query.problems.append(problem)

    def resolve(self, entity, path, what):
        """The column a property path names: a field, an embedded value's field, or a to-one's key (owner.id). A path
        through anything else is a join, and skipped."""
        shown = '.'.join(path)
        props, prop, i = entity.props, None, 0
        while i < len(path):
            prop = props.get(path[i])
            if prop is None:
                raise _Skip(f'{what}: {entity.decl.name} has no property {shown}')
            if prop.kind == 'embedded' and i + 1 < len(path):
                props, i = prop.sub, i + 1
                continue
            break
        assert prop is not None
        rest = path[i + 1:]
        if prop.kind == 'basic' and not rest:
            return _Column(prop.column, shown, prop.name, prop.rule, str(prop.type))
        if prop.kind == 'to_one':
            if not rest:
                raise _Skip(f'{what}: compares the whole {prop.type.simple} entity - compare its key '
                            f'({shown}.id, findBy{shown[:1].upper()}{shown[1:]}Id)')
            column, target_id = self.sources.join_column(prop)
            target_name = target_id.name if target_id else 'id'
            if len(rest) == 1 and rest[0] == target_name:
                return _Column(column, shown, querygen.camel(column), target_id.rule if target_id else None,
                               str(target_id.type) if target_id else 'id')
            raise _Skip(f'{what}: {shown} goes through {prop.name} to its {".".join(rest)} - a join; write it by hand')
        if prop.kind in ('many', 'skip'):
            raise _Skip(f'{what}: {prop.why}')
        if prop.kind == 'embedded':
            raise _Skip(f'{what}: compares the whole embedded {prop.type.simple} - compare its fields')
        raise _Skip(f'{what}: {shown} is not a column')

    def finish(self, entity, query, method, distinct, conditions, order, limit) -> dict[str, Any]:
        """The SELECT for a method returning rows - the entity's or a projection's columns - its keyset, and its
        columns' notes."""
        how_many, row_type = _unwrap(method.returns)
        columns = self.row_columns(entity, row_type)
        selected, aliases, doc = self.select_list(entity, columns, query)
        sql = 'SELECT ' + ('DISTINCT ' if distinct else '') + ', '.join(selected) + ' FROM ' + self.table_sql(entity)
        sql += (' WHERE ' + conditions if conditions else '') + (' ORDER BY ' + ', '.join(order) if order else '')
        sql += f' LIMIT {limit}' if limit else ''
        definition: dict[str, Any] = {'sql': sql}
        if doc:
            definition['columns'] = doc
        if how_many == 'many' and not order and not limit:
            definition['keyset'] = self.keyset(entity, aliases)
        if any(p.type.simple in ('Pageable', 'Sort') for p in method.params):
            query.notes.append('Pageable/Sort: pages with ?page= and page_size' +
                               (', or the cursor' if definition.get('keyset') else '') + '; a Sort is not taken '
                               "from the caller - the order is the method's")
        return definition

    def row_columns(self, entity, row_type):
        """The columns of a row: the entity's, or a projection's - an interface of getters, a record, or a class
        with one constructor - each property one of the entity's columns."""
        if row_type is None:
            raise _Skip('its return type says nothing of what a row is')
        if row_type.simple == entity.decl.name:
            return self.columns_of(entity)
        decl = self.sources.find(row_type.name, entity.decl)
        if decl is None:
            raise _Skip(f'it returns {row_type}, neither the entity nor a projection among the sources')
        if decl.annotation('Entity'):
            raise _Skip(f'it returns {decl.name}, another entity - a join')
        if decl.kind == 'interface':
            if any(m.annotation('Value') for m in decl.methods):
                raise _Skip(f'{decl.name} is an open projection (@Value): its values are SpEL')
            names = [_property_of_getter(m.name) for m in decl.methods if not m.has_body and not m.params]
        elif decl.kind == 'record':
            names = [c.name for c in decl.components]
        else:
            constructors = [m for m in decl.methods if m.returns is None]
            if len(constructors) != 1:
                raise _Skip(f'{decl.name} is a class projection with {len(constructors)} constructors - one is read')
            names = [p.name for p in constructors[0].params]
        if not names or None in names:
            raise _Skip(f'{decl.name} has a method that is not a getter: not a projection this importer reads')
        return [self.resolve(entity, [n], f'projection {decl.name}') for n in names]


def _masked(sql, dialect):
    """`sql` with its string literals and comments blanked, the same length - quoted identifiers kept, so a table
    or a column can be read from it. MySQL's "..." is a string, and its strings take backslash escapes."""
    if dialect in sqltools.BACKSLASH_ESCAPE_DIALECTS:
        strings = r"'(?:[^'\\]|\\.|'')*'|\"(?:[^\"\\]|\\.|\"\")*\""
    else:
        strings = r"'(?:[^']|'')*'"
    return re.sub(f'{strings}|{_COMMENT}', lambda m: ' ' * len(m.group()), sql, flags=re.S)


def _tables_named(masked):
    """(schema, table) after each FROM and JOIN of a statement with its literals and comments blanked - not a CTE's
    name, not a subquery, not EXTRACT(YEAR FROM x)."""
    ctes = {m.lower() for m in re.findall(r'(?:\bWITH(?:\s+RECURSIVE)?|,)\s+([A-Za-z_][\w$]*)\s+AS\s*\(', masked,
                                          re.I)}
    found = []
    name = r'(?:[A-Za-z_][\w$]*|"[^"]+"|`[^`]+`)'
    for match in re.finditer(rf'\b(FROM|JOIN)\s+({name}(?:\s*\.\s*{name})?)', masked, re.I):
        if match.group(1).upper() == 'FROM' and re.search(
                r'\b(EXTRACT|SUBSTRING|SUBSTR|TRIM|OVERLAY|POSITION)\s*\([^()]*$', masked[:match.start()], re.I):
            continue
        parts = [p.strip().strip('"`') for p in match.group(2).split('.')]
        schema, table = (parts[0], parts[1]) if len(parts) == 2 else (None, parts[0])
        if table.lower() in ctes or table.upper() in ('SELECT', 'LATERAL', 'UNNEST'):
            continue
        if (schema, table) not in found:
            found.append((schema, table))
    return found


def _repository_part(name):
    """AssetRepository -> asset: what its queries' names start with."""
    stem = re.sub(r'(Jpa)?(Repository|Repo|Dao)$', '', name) or name
    return physical(stem)


# ---- Derived queries ----

def _split(text, word):
    """`a{word}B` split where the word is followed by an upper-case letter, as Spring splits And and Or."""
    return re.split(rf'{word}(?=[A-Z])', text)


class _Derived:
    def __init__(self, importer, entity, method, query, verb, subject, predicate):
        self.importer, self.entity, self.method, self.query = importer, entity, method, query
        self.verb, self.subject, self.predicate = verb, subject, predicate
        self.arguments = list(query.values)

    def next_argument(self, part):
        if not self.arguments:
            raise _Skip(f'{part} needs a parameter the method does not have')
        return self.arguments.pop(0)

    def definition(self):
        importer, entity = self.importer, self.entity
        criteria, order_text = self.predicate, None
        found = re.search(r'OrderBy(?=[A-Z])', criteria)
        if found:
            criteria, order_text = criteria[:found.start()], criteria[found.end():]
        all_ignore_case = False
        ignore = re.search(r'AllIgnor(?:e|ing)Case$', criteria)
        if ignore:
            criteria, all_ignore_case = criteria[:ignore.start()], True
        groups, used = [], []
        for or_part in (_split(criteria, 'Or') if criteria else []):
            conditions = [self.condition(part, all_ignore_case, used) for part in _split(or_part, 'And')]
            groups.append(conditions)
        if self.arguments:
            raise _Skip(f"its name compares {sum(len(g) for g in groups)} propert(ies) but it takes more parameters "
                        f"({', '.join(p.name for p in self.arguments)} left over)")
        if len(groups) > 1:
            where = ' OR '.join(f"({' AND '.join(g)})" if len(g) > 1 else g[0] for g in groups)
        else:
            where = ' AND '.join(groups[0]) if groups else ''
        order = [self.order(block, used) for block in re.split(r'(?:(?<=Asc)|(?<=Desc))(?=[A-Z])', order_text)] \
            if order_text else []
        importer.check(entity, used, self.query)
        table = importer.table_sql(entity)
        where_sql = ' WHERE ' + where if where else ''
        how_many, row_type = _unwrap(self.method.returns)
        if self.verb == 'count':
            if row_type is None or row_type.simple not in ('long', 'Long', 'int', 'Integer'):
                raise _Skip(f'countBy returns {self.method.returns}, not a number')
            counted = 'COUNT(*)'
            if 'Distinct' in self.subject:
                ids = [c for c in importer.columns_of(entity) if self.entity.props.get(c.label.split('.')[0])
                       and self.entity.props[c.label.split('.')[0]].id]
                if len(ids) != 1:
                    raise _Skip('countDistinctBy needs a single @Id column to count')
                counted = f'COUNT(DISTINCT {importer.quote(ids[0].name)})'
            return {'sql': f'SELECT {counted} AS {importer.quote("count")} FROM {table}{where_sql}'}
        if self.verb == 'exists':
            if row_type is None or row_type.simple not in ('boolean', 'Boolean'):
                raise _Skip(f'existsBy returns {self.method.returns}, not a boolean')
            return {'sql': f'SELECT EXISTS (SELECT 1 FROM {table}{where_sql}) AS {importer.quote("exists")}'}
        if how_many == 'none':
            raise _Skip('it returns nothing')
        limit_match = re.search(r'(?:First|Top)(\d*)', self.subject)
        limit = int(limit_match.group(1) or 1) if limit_match else None
        return importer.finish(entity, self.query, self.method, 'Distinct' in self.subject, where, order, limit)

    def property(self, text, what):
        """A part's property: Spring's PropertyPath - the longest prefix that is a property, then the rest within it;
        `_` splits explicitly (owner_id)."""
        entity = self.entity
        if '_' in text:
            return self.importer.resolve(entity, [_uncapitalize(p) for p in text.split('_') if p], what)
        path = self.path(entity.props, text)
        if path is None:
            raise _Skip(f'{what}: {entity.decl.name} has no property {_uncapitalize(text)}')
        return self.importer.resolve(entity, path, what)

    def path(self, props, text):
        name = _uncapitalize(text)
        if name in props:
            return [name]
        for i in range(len(text) - 1, 0, -1):
            if not text[i].isupper():
                continue
            head, tail = _uncapitalize(text[:i]), text[i:]
            prop = props.get(head)
            if prop is None:
                continue
            if prop.kind == 'embedded':
                rest = self.path(prop.sub, tail)
            elif prop.kind == 'to_one':
                target = self.importer.sources.find(prop.target) if prop.target else None
                if target is not None and target.annotation('Entity'):
                    rest = self.path(self.importer.sources.entity(target).props, tail)
                else:  # its entity isn't in the sources: only its key, by the name keys usually have
                    rest = ['id'] if _uncapitalize(tail) == 'id' else None
            elif prop.kind == 'basic':
                continue
            else:  # a collection: resolve() says it's a join
                rest = [_uncapitalize(tail)]
            if rest:
                return [head] + rest
        return None

    def condition(self, part, all_ignore_case, used):
        stripped = re.sub(r'Ignor(?:e|ing)Case$', '', part)
        explicit_ignore_case = stripped != part
        part = stripped
        kind, property_text = 'eq', part
        for candidate, words in _KEYWORDS:
            word = next((w for w in words if part.endswith(w) and len(part) > len(w)), None)
            if word:
                kind, property_text = candidate, part[:-len(word)]
                break
        try:
            column = self.property(property_text, part)
        except _Skip:
            if property_text == part:
                raise
            try:  # a property whose name ends like a keyword: loggedIn is no In on logged
                column, kind = self.property(part, part), 'eq'
            except _Skip:
                raise _Skip(f'{part}: {self.entity.decl.name} has no property {_uncapitalize(property_text)}') \
                    from None
        if kind in _UNSUPPORTED_KEYWORDS:
            raise _Skip(f'{part}: {_UNSUPPORTED_KEYWORDS[kind]} is not imported')
        used.append(column)
        importer, query, entity = self.importer, self.query, self.entity
        quoted = importer.quote(column.name)
        text_column = column.java.rsplit('.', 1)[-1] in ('String', 'CharSequence', 'char', 'Character')
        if explicit_ignore_case and not text_column:
            raise _Skip(f'{part}IgnoreCase: {column.label} is not text')
        ignore_case = (explicit_ignore_case or all_ignore_case) and text_column  # AllIgnoreCase: where it can
        if kind == 'is_null':
            return f'{quoted} IS NULL'
        if kind == 'is_not_null':
            return f'{quoted} IS NOT NULL'
        if kind in ('true', 'false'):
            return f'{quoted} = {importer.boolean(kind == "true")}'
        if kind == 'between':
            low = query.typed(entity, column, self.next_argument(part))
            high = query.typed(entity, column, self.next_argument(part))
            return f'{quoted} BETWEEN {low} AND {high}'
        argument = self.next_argument(part)
        if kind in ('in', 'not_in'):
            marker = query.typed(entity, column, argument, 'list')
            return f"{quoted} {'NOT IN' if kind == 'not_in' else 'IN'} ({marker})"
        if kind in ('like', 'not_like', 'starting', 'ending', 'containing', 'not_containing'):
            marker = query.typed(entity, column, argument, 'like')
            negated = 'NOT ' if kind.startswith('not_') else ''
            if kind in ('like', 'not_like'):
                value, escape = marker, ''
            elif importer.dialect == 'mysql':
                return self.mysql_text_match(kind, quoted, marker, ignore_case)
            else:
                escaped = f"REPLACE(REPLACE(REPLACE({marker}, '{_LIKE_ESCAPE}', '{_LIKE_ESCAPE * 2}'), '%', " \
                          f"'{_LIKE_ESCAPE}%'), '_', '{_LIKE_ESCAPE}_')"
                parts = (["'%'"] if kind != 'starting' else []) + [escaped] + (["'%'"] if kind != 'ending' else [])
                value, escape = importer.concat(*parts), f" ESCAPE '{_LIKE_ESCAPE}'"
            if ignore_case:
                return f'UPPER({quoted}) {negated}LIKE UPPER({value}){escape}'
            return f'{quoted} {negated}LIKE {value}{escape}'
        marker = query.typed(entity, column, argument)
        if ignore_case:
            return f'UPPER({quoted}) {_COMPARISONS[kind]} UPPER({marker})'
        return f'{quoted} {_COMPARISONS[kind]} {marker}'

    @staticmethod
    def mysql_text_match(kind, quoted, marker, ignore_case):
        """StartingWith, EndingWith and Containing on MySQL by position, not LIKE: no wildcard to escape, and no `%` in
        the SQL - which a MySQL statement with parameters is sent with doubled (sqltools.bind_parameters, for the
        `format` paramstyle), and mysql-connector 9 doesn't undo, so REPLACE(x, '%', '!%') would match nothing.
        INSTR and LOCATE compare by the column's collation, as LIKE does."""
        if ignore_case:
            quoted, marker = f'UPPER({quoted})', f'UPPER({marker})'
        if kind == 'starting':
            return f'LOCATE({marker}, {quoted}) = 1'
        if kind == 'ending':  # found where it would have to start to end the value, or not at all
            return f'LOCATE({marker}, {quoted}, CHAR_LENGTH({quoted}) - CHAR_LENGTH({marker}) + 1) > 0'
        return f"INSTR({quoted}, {marker}) {'= 0' if kind == 'not_containing' else '> 0'}"

    def order(self, block, used):
        match = re.match(r'^(.+?)(Asc|Desc)?$', block)
        if not match:
            raise _Skip(f'OrderBy{block}: not an order Spring Data reads')
        column = self.property(match.group(1), f'OrderBy{block}')
        used.append(column)
        return self.importer.quote(column.name) + (' DESC' if match.group(2) == 'Desc' else ' ASC')


# ---- JPQL, the one-entity subset ----

_JPQL_TOKEN = re.compile(r"""\s+|(?P<string>'(?:[^']|'')*')|(?P<named>:[A-Za-z_][\w$]*)|(?P<positional>\?[0-9]+)
    |(?P<number>[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?[lLdDfF]?)|(?P<op><>|!=|<=|>=|[=<>(),*+/-])
    |(?P<word>[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)|(?P<other>.)""", re.S | re.X)
_JPQL_UNSUPPORTED = {
    'JOIN': 'a join', 'LEFT': 'a join', 'INNER': 'a join', 'RIGHT': 'a join', 'OUTER': 'a join', 'FETCH': 'a join',
    'NEW': 'a constructor expression (SELECT NEW ...)', 'GROUP': 'GROUP BY', 'HAVING': 'HAVING', 'UNION': 'UNION',
    'INTERSECT': 'INTERSECT', 'EXCEPT': 'EXCEPT', 'CASE': 'a CASE expression', 'MEMBER': 'MEMBER OF (a collection)',
    'EMPTY': 'IS EMPTY (a collection)', 'EXISTS': 'a subquery (EXISTS)', 'ANY': 'a subquery (ANY)',
    'ALL': 'a subquery (ALL)', 'SOME': 'a subquery (SOME)', 'TREAT': 'TREAT', 'TYPE': 'TYPE()',
    'SELECT': 'a subquery', 'NULLS': 'NULLS FIRST/LAST',
}


class _Jpql:
    """`SELECT a FROM Asset a WHERE a.field op :param [AND|OR ...] [ORDER BY a.field [ASC|DESC], ...]` - also SELECT
    DISTINCT a, SELECT COUNT(a) and SELECT a.x, a.y - as SQL on the entity's table. Anything else is skipped, saying
    what it was."""

    def __init__(self, importer, text, method, query) -> None:
        self.importer, self.method, self.query = importer, method, query
        self.tokens = []
        for match in _JPQL_TOKEN.finditer(text):
            kind = match.lastgroup
            if kind is None:
                continue
            if kind == 'other':
                raise _Skip(f"its JPQL has {match.group()!r}, which this importer doesn't translate")
            self.tokens.append((kind, match.group()))
        self.i = 0
        self.entity: Any = None
        self.alias: str | None = None
        self.used: list[_Column] = []

    def peek(self, offset=0):
        position = self.i + offset
        return self.tokens[position] if position < len(self.tokens) else ('end', '')

    def word(self, offset=0):
        kind, value = self.peek(offset)
        return value.upper() if kind == 'word' else None

    def take(self, expected=None):
        kind, value = self.peek()
        if kind == 'end' or (expected and (value.upper() if kind == 'word' else value) != expected):
            raise _Skip(f"its JPQL isn't in the subset this importer translates (expected {expected or 'more'}, "
                        f"found {value or 'the end'})")
        self.i += 1
        return kind, value

    def definition(self):
        for kind, value in self.tokens:
            if kind == 'word' and value.upper() in _JPQL_UNSUPPORTED and value.upper() != 'SELECT':
                raise _Skip(f'its JPQL has {_JPQL_UNSUPPORTED[value.upper()]} - write the SQL by hand')
        if sum(1 for kind, value in self.tokens if kind == 'word' and value.upper() == 'SELECT') > 1:
            raise _Skip('its JPQL has a subquery - write the SQL by hand')
        select, distinct = None, False
        if self.word() == 'SELECT':
            self.take()
            if self.word() == 'DISTINCT':
                self.take()
                distinct = True
            start = self.i
            while self.word() != 'FROM':
                if self.peek()[0] == 'end':
                    raise _Skip('its JPQL has no FROM')
                self.i += 1
            select = self.tokens[start:self.i]
        self.take('FROM')
        _, entity_name = self.take()
        entity_decl = next((e for e in self.importer.sources.entities() if e.jpql == entity_name
                            or e.decl.qualified == entity_name), None)
        if entity_decl is None:
            raise _Skip(f'its JPQL reads {entity_name}, an entity not among the sources')
        self.entity = self.importer.needs(entity_decl, entity_name)
        if self.word() == 'AS':
            self.take()
        if self.peek()[0] == 'word' and self.word() not in ('WHERE', 'ORDER'):
            self.alias = self.take()[1]
        if self.peek() == ('op', ','):
            raise _Skip('its JPQL reads two entities (FROM a, b) - a join')
        where = ''
        if self.word() == 'WHERE':
            self.take()
            where = self.disjunction()
        order = []
        if self.word() == 'ORDER':
            self.take()
            self.take('BY')
            while True:
                column = self.path_column(self.take()[1])
                direction = ' ASC'
                if self.word() in ('ASC', 'DESC'):
                    direction = ' ' + self.take()[1].upper()
                order.append(self.importer.quote(column.name) + direction)
                if self.peek() != ('op', ','):
                    break
                self.take()
        if self.peek()[0] != 'end':
            raise _Skip(f"its JPQL goes on past what this importer translates ('{self.peek()[1]}')")
        importer = self.importer
        importer.check(self.entity, self.used, self.query)
        table = importer.table_sql(self.entity)
        where_sql = ' WHERE ' + where if where else ''
        selected = self.selection(select)
        if selected == 'count':
            return {'sql': f'SELECT COUNT(*) AS {importer.quote("count")} FROM {table}{where_sql}'}
        if selected == 'entity':
            return importer.finish(self.entity, self.query, self.method, distinct, where, order, None)
        listed, aliases, doc = importer.select_list(self.entity, selected, self.query)
        sql = 'SELECT ' + ('DISTINCT ' if distinct else '') + ', '.join(listed) + f' FROM {table}{where_sql}'
        sql += ' ORDER BY ' + ', '.join(order) if order else ''
        return {'sql': sql, **({'columns': doc} if doc else {})}

    def selection(self, select):
        """'entity', 'count' or the columns of SELECT a.x, a.y."""
        if select is None or select == [('word', self.alias)] or (not self.alias and select == []):
            return 'entity'
        words = [v.upper() for k, v in select if k == 'word']
        if words and words[0] == 'COUNT' and len(select) >= 4 and select[1] == ('op', '(') and select[-1] == \
                ('op', ')'):
            return 'count'
        columns = []
        for position, (kind, value) in enumerate(select):
            if position % 2:
                if (kind, value) != ('op', ','):
                    raise _Skip('its JPQL selects an expression, not the entity or its fields')
            elif kind != 'word' or self.peek_is_call(select, position):
                raise _Skip(f'its JPQL selects {value} - an expression, not the entity or its fields')
            else:
                columns.append(self.path_column(value))
        return columns

    @staticmethod
    def peek_is_call(tokens, position):
        return position + 1 < len(tokens) and tokens[position + 1] == ('op', '(')

    def path_column(self, text):
        parts = text.split('.')
        if self.alias and parts[0] == self.alias:
            parts = parts[1:]
        if not parts:
            raise _Skip(f'its JPQL compares the entity {text} itself')
        column = self.importer.resolve(self.entity, parts, f'JPQL {text}')
        self.used.append(column)
        return column

    def disjunction(self):
        parts = [self.conjunction()]
        while self.word() == 'OR':
            self.take()
            parts.append(self.conjunction())
        return ' OR '.join(parts)

    def conjunction(self):
        parts = [self.negation()]
        while self.word() == 'AND':
            self.take()
            parts.append(self.negation())
        return ' AND '.join(parts)

    def negation(self):
        if self.word() == 'NOT':
            self.take()
            return 'NOT ' + self.negation()
        if self.peek() == ('op', '('):
            self.take()
            if self.word() == 'SELECT':
                raise _Skip('its JPQL has a subquery - write the SQL by hand')
            inner = self.disjunction()
            self.take(')')
            return f'({inner})'
        return self.predicate()

    def predicate(self):
        kind, value = self.take()
        if kind != 'word':
            raise _Skip(f'its JPQL compares {value} with a property - put the property first')
        if self.peek() == ('op', '('):
            raise _Skip(f'its JPQL calls a function ({value}) - write the SQL by hand')
        column = self.path_column(value)
        quoted = self.importer.quote(column.name)
        negated = ''
        if self.word() == 'IS':
            self.take()
            if self.word() == 'NOT':
                self.take()
                negated = 'NOT '
            self.take('NULL')
            return f'{quoted} IS {negated}NULL'
        if self.word() == 'NOT':
            self.take()
            negated = 'NOT '
        operator = self.word()
        if operator == 'BETWEEN':
            self.take()
            low = self.operand(column)
            self.take('AND')
            return f'{quoted} {negated}BETWEEN {low} AND {self.operand(column)}'
        if operator == 'IN':
            self.take()
            if self.peek() == ('op', '('):
                self.take()
                if self.peek()[0] in ('named', 'positional') and self.peek(1) == ('op', ')'):
                    items = self.operand(column, 'list')
                else:
                    items = self.operand(column)
                    while self.peek() == ('op', ','):
                        self.take()
                        items += ', ' + self.operand(column)
                self.take(')')
            else:
                items = self.operand(column, 'list')
            return f'{quoted} {negated}IN ({items})'
        if operator == 'LIKE':
            self.take()
            pattern = self.operand(column, 'like')
            escape = ''
            if self.word() == 'ESCAPE':
                self.take()
                escape = ' ESCAPE ' + self.literal(self.take())
            return f'{quoted} {negated}LIKE {pattern}{escape}'
        if negated:
            raise _Skip('its JPQL has NOT before an operator this importer does not translate')
        kind, symbol = self.take()
        if kind != 'op' or symbol not in ('=', '<>', '!=', '<', '<=', '>', '>='):
            raise _Skip(f"its JPQL compares with {symbol}, which this importer doesn't translate")
        return f"{quoted} {'<>' if symbol == '!=' else symbol} {self.operand(column)}"

    def operand(self, column, mode='value'):
        kind, value = self.peek()
        if kind in ('named', 'positional'):
            self.take()
            values = self.query.values
            if kind == 'named':
                param = next((p for p in values if self.query.java_name(p) == value[1:]), None)
                if param is None:
                    raise _Skip(f'{value} names no parameter of the method (@Param or its name)')
            else:
                index = int(value[1:])
                if not 1 <= index <= len(values):
                    raise _Skip(f'{value} names no parameter of the method (it has {len(values)})')
                param = values[index - 1]
            return self.query.typed(self.entity, column, param, mode)
        if kind == 'word' and self.word() not in ('TRUE', 'FALSE', 'NULL'):
            if self.peek(1) == ('op', '('):
                raise _Skip(f'its JPQL calls a function ({value}) - write the SQL by hand')
            self.take()
            return self.importer.quote(self.path_column(value).name)
        return self.literal(self.take())

    def literal(self, token):
        kind, value = token
        if kind == 'string':
            return value.replace('\\', '\\\\') if self.importer.dialect == 'mysql' else value
        if kind == 'number':
            return value.rstrip('lLdDfF')
        if kind == 'word' and value.upper() in ('TRUE', 'FALSE'):
            return self.importer.boolean(value.upper() == 'TRUE')
        raise _Skip(f"its JPQL has {value}, which this importer doesn't translate")


# ---- The entry points ----

def read_sources(paths):
    """[{'name', 'text'}] from Java files, and from folders read for *.java - for the command line."""
    sources = []
    for path in paths:
        if os.path.isdir(path):
            files = sorted(os.path.join(folder, name) for folder, _, names in os.walk(path) for name in names
                           if name.endswith('.java'))
        elif os.path.isfile(path):
            files = [path]
        else:
            raise ApiError(f'{path}: no such file or folder', code='invalid_body')
        for file in files:
            with open(file, encoding='utf-8', errors='replace') as f:
                sources.append({'name': file, 'text': f.read()})
    if not sources:
        raise ApiError(f"No .java files in {', '.join(paths)}", code='invalid_body')
    return sources


def import_repositories(connection_name, sources, names='column', prefix='', collection=None, schema=None,
                        naming='spring', check=True):
    """{'queries': [...], 'methods': [...], 'notes': [...]} - a configuration file's queries made from the Spring Data
    repositories in `sources` ([{'name', 'text'}], Java source), and each method's outcome. Nothing is saved."""
    if names not in querygen.NAMES:
        raise ApiError(f"names must be one of: {', '.join(querygen.NAMES)}", code='invalid_body')
    if naming not in NAMINGS:
        raise ApiError(f"naming must be one of: {', '.join(NAMINGS)}", code='invalid_body')
    if not isinstance(check, bool):
        raise ApiError('check must be true or false', code='invalid_body')
    if not isinstance(sources, list) or not sources or len(sources) > MAX_SOURCES or not all(
            isinstance(s, dict) and set(s) == {'name', 'text'} and isinstance(s['name'], str) and s['name']
            and isinstance(s['text'], str) for s in sources):
        raise ApiError(f'sources must be a list of 1 to {MAX_SOURCES} {{"name", "text"}} objects - Java source files',
                       code='invalid_body')
    too_big = [s['name'] for s in sources if len(s['text']) > MAX_SOURCE_CHARACTERS]
    if too_big:
        raise ApiError(f"{', '.join(too_big)}: more than {MAX_SOURCE_CHARACTERS:,} characters - not a repository or "
                       'an entity', code='invalid_body')
    if collection:
        store.validate_collection_name(collection)
    if prefix:
        store.saved_path_for_name(prefix)
    dialect = store.get_connection(connection_name)['db']
    if dialect not in querygen.DIALECTS:
        raise ApiError('Repositories are imported for PostgreSQL, MySQL, MariaDB and SQLite connections, not '
                       f'{dialect}', code='unsupported_operation')
    if schema and dialect == 'sqlite':
        raise ApiError('An SQLite table has no schema to name', code='invalid_body')
    try:
        importer = _Importer(connection_name, dialect, sources, names, prefix or '', collection, schema, naming, check)
        result = importer.run()
    except RecursionError:  # generics or parentheses nested thousands deep: no repository is written so
        raise ApiError('The Java or a query in it is nested too deeply to read - not a repository or an entity',
                       code='invalid_body') from None
    if not check:
        result['notes'].insert(0, f'Not checked against {connection_name}: tables, columns and parameter types are '
                                  "the Java's alone")
    return result
