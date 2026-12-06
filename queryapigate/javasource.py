"""Java source text, read as far as a Spring Data import needs it (springimport.py): the declarations - packages,
imports, classes, interfaces, records and enums, their annotations, fields and method signatures - never the
statements inside a method's body, which are skipped whole.

No Java toolchain: QueryAPIGate is a Python server, and a repository's interfaces and entities are plain text. What
this reads is what the declarations of a Spring Boot application are written with: comments anywhere, Javadoc (kept,
for a query's description), annotations whose arguments span lines, string concatenation and text blocks (`\"\"\"`)
in an annotation, constants named in one (resolved later, against the sources' `static final String`s), generics
nested to any depth, varargs, arrays, and nested and generic types. A file it can't read raises JavaSyntaxError with
the line, and the importer reports that file rather than failing the rest.

Expressions are kept only where they can be constants: a string, a number, a boolean, a name (`FetchType.LAZY`), a
class literal, and `+` between them. Anything else in a field's initializer or an annotation is Unresolved - the
importer says it couldn't read it, never guesses.
"""
import re
from dataclasses import dataclass, field
from typing import Any


class JavaSyntaxError(ValueError):
    def __init__(self, message, line):
        super().__init__(f'line {line}: {message}')
        self.line, self.reason = line, message


# ---- Tokens ----

@dataclass
class Token:
    kind: str     # ident, string, char, number, op, eof
    value: str    # a string's or a text block's value, decoded
    line: int
    doc: str | None = None  # the Javadoc comment just before it


_IDENT = re.compile(r'[^\W\d][\w$]*|\$[\w$]*')
_NUMBER = re.compile(r'(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|(?:\d[\d_]*)?\.?\d[\d_]*(?:[eE][+-]?\d+)?)[lLfFdD]?')
_ESCAPES = {'n': '\n', 't': '\t', 'b': '\b', 'r': '\r', 'f': '\f', 's': ' ', '"': '"', "'": "'", '\\': '\\'}
_OPERATORS = ('...', '::', '->')


def _unescape(text, line):
    out, i = [], 0
    while i < len(text):
        char = text[i]
        if char != '\\':
            out.append(char)
            i += 1
            continue
        nxt = text[i + 1:i + 2]
        if nxt in _ESCAPES:
            out.append(_ESCAPES[nxt])
            i += 2
        elif nxt == '\n':  # a text block's line continuation
            i += 2
        elif nxt == 'u':
            j = i + 1
            while j < len(text) and text[j] == 'u':
                j += 1
            try:
                out.append(chr(int(text[j:j + 4], 16)))
            except ValueError:
                raise JavaSyntaxError('a bad \\u escape', line) from None
            i = j + 4
        elif nxt.isdigit():
            j = i + 1
            while j < len(text) and j < i + 4 and text[j] in '01234567':
                j += 1
            out.append(chr(int(text[i + 1:j], 8)))
            i = j
        else:
            raise JavaSyntaxError(f'an unknown escape \\{nxt}', line)
    return ''.join(out)


def _text_block(raw, line):
    """A text block's value (JLS 3.10.6): the incidental indentation - the least of its non-blank lines' and the
    closing delimiter's line - taken off every line, trailing spaces taken off, then the escapes."""
    lines = raw.split('\n')
    closing_own_line = lines[-1].strip() == ''
    significant = [ln for ln in lines[:-1] if ln.strip()] + [lines[-1]]
    indent = min((len(ln) - len(ln.lstrip(' \t')) for ln in significant), default=0)
    if not closing_own_line:
        indent = min([indent] + [len(lines[-1]) - len(lines[-1].lstrip(' \t'))])
    stripped = [ln[indent:].rstrip(' \t') for ln in lines]
    if closing_own_line:
        stripped[-1] = ''
    return _unescape('\n'.join(stripped), line)


def _javadoc(text):
    """A Javadoc comment's first paragraph, its `*` margins and tags taken off."""
    body = text[3:-2]
    lines = [re.sub(r'^\s*\*?\s?', '', ln).rstrip() for ln in body.split('\n')]
    paragraph = []
    for ln in lines:
        if ln.startswith('@'):
            break
        if not ln.strip():
            if paragraph:
                break
            continue
        paragraph.append(ln.strip())
    summary = ' '.join(paragraph)
    # [^{}] and [^<>]: a scan stops at the next tag's start, so an unclosed one can't make it quadratic (ReDoS)
    summary = re.sub(r'\{@(?:code|link|linkplain|literal)\s([^{}]*)\}', lambda m: m.group(1).strip(), summary)
    return re.sub(r'<[^<>]+>', '', summary).strip() or None


def tokenize(source):
    tokens, i, line, doc = [], 0, 1, None
    n = len(source)
    while i < n:
        char = source[i]
        if char == '\n':
            line += 1
            i += 1
        elif char in ' \t\r\f﻿':
            i += 1
        elif source.startswith('//', i):
            end = source.find('\n', i)
            i = n if end < 0 else end
        elif source.startswith('/*', i):
            end = source.find('*/', i + 2)
            if end < 0:
                raise JavaSyntaxError('a comment that never ends', line)
            text = source[i:end + 2]
            if text.startswith('/**') and text != '/**/':
                doc = _javadoc(text)
            line += text.count('\n')
            i = end + 2
        elif source.startswith('"""', i):
            start_line = line
            j = source.find('\n', i + 3)
            if j < 0 or source[i + 3:j].strip():
                raise JavaSyntaxError('a text block must start on a new line after """', line)
            k = j + 1
            while True:
                end = source.find('"""', k)
                if end < 0:
                    raise JavaSyntaxError('a text block that never ends', start_line)
                backslashes = len(source[k:end]) - len(source[k:end].rstrip('\\'))
                if backslashes % 2 == 0:
                    break
                k = end + 1
            raw = source[j + 1:end]
            tokens.append(Token('string', _text_block(raw, start_line), start_line, doc))
            doc = None
            line += source[i:end + 3].count('\n')
            i = end + 3
        elif char in '"\'':
            j = i + 1
            while j < n and source[j] != char:
                if source[j] == '\\':
                    j += 1
                if j < n and source[j] == '\n':
                    raise JavaSyntaxError('a string that runs past the end of its line', line)
                j += 1
            if j >= n:
                raise JavaSyntaxError('a string that never ends', line)
            tokens.append(Token('string' if char == '"' else 'char', _unescape(source[i + 1:j], line), line, doc))
            doc = None
            i = j + 1
        else:
            match = _IDENT.match(source, i)
            if match:
                tokens.append(Token('ident', match.group(), line, doc))
            else:
                match = _NUMBER.match(source, i) if char.isdigit() or (char == '.' and source[i + 1:i + 2].isdigit()) \
                    else None
                if match and match.group():
                    tokens.append(Token('number', match.group(), line, doc))
                else:
                    op = next((o for o in _OPERATORS if source.startswith(o, i)), char)
                    tokens.append(Token('op', op, line, doc))
                    i += len(op)
                    doc = None
                    continue
            doc = None
            i = match.end()
    tokens.append(Token('eof', '', line))
    return tokens


# ---- What is declared ----

@dataclass
class Ref:
    """A name in an expression: a constant (`Queries.BY_OWNER`), an enum constant (`FetchType.LAZY`)."""
    name: str

    @property
    def simple(self):
        return self.name.rsplit('.', 1)[-1]


@dataclass
class ClassLiteral:
    name: str


@dataclass
class Concat:
    """`"a" + CONSTANT + "b"`: parts to resolve against the sources' constants."""
    parts: list


@dataclass
class Unresolved:
    text: str


@dataclass
class Annotation:
    name: str                       # its simple name: Query, not org.springframework...Query
    args: dict[str, Any] = field(default_factory=dict)  # a lone value is 'value'

    def get(self, key, default=None):
        return self.args.get(key, default)


@dataclass
class TypeRef:
    name: str                       # as written, without its type arguments: Page, java.util.List, int
    args: list = field(default_factory=list)  # TypeRef, or None for a wildcard with no bound
    dims: int = 0                   # array dimensions; varargs add one

    @property
    def simple(self):
        return self.name.rsplit('.', 1)[-1]

    def __str__(self):
        text = self.name
        if self.args:
            text += '<' + ', '.join('?' if a is None else str(a) for a in self.args) + '>'
        return text + '[]' * self.dims


@dataclass
class Param:
    name: str
    type: TypeRef
    annotations: list = field(default_factory=list)
    varargs: bool = False


@dataclass
class Member:
    name: str
    annotations: list = field(default_factory=list)
    modifiers: set = field(default_factory=set)
    doc: str | None = None
    line: int = 0

    def annotation(self, *names):
        return next((a for a in self.annotations if a.name in names), None)


@dataclass
class Field(Member):
    type: TypeRef = field(default_factory=lambda: TypeRef('Object'))
    value: Any = None               # the initializer, if a constant


@dataclass
class Method(Member):
    returns: TypeRef | None = None  # None: a constructor
    params: list = field(default_factory=list)
    type_params: list = field(default_factory=list)
    has_body: bool = False


@dataclass
class TypeDecl(Member):
    kind: str = 'class'             # class, interface, enum, record, annotation
    type_params: list = field(default_factory=list)
    extends: list = field(default_factory=list)
    implements: list = field(default_factory=list)
    fields: list = field(default_factory=list)
    methods: list = field(default_factory=list)
    types: list = field(default_factory=list)
    constants: list = field(default_factory=list)   # an enum's
    components: list = field(default_factory=list)  # a record's
    package: str = ''
    imports: list = field(default_factory=list)
    outer: Any = None
    path: str = ''

    @property
    def qualified(self):
        names, decl = [], self
        while decl is not None:
            names.append(decl.name)
            decl = decl.outer
        return '.'.join(([self.package] if self.package else []) + names[::-1])


_MODIFIERS = {'public', 'protected', 'private', 'static', 'final', 'abstract', 'default', 'synchronized', 'native',
              'transient', 'volatile', 'strictfp', 'sealed'}
_PRIMITIVES = {'boolean', 'byte', 'short', 'int', 'long', 'char', 'float', 'double', 'void'}
_OPEN = {'(': ')', '{': '}', '[': ']'}


class _Parser:
    def __init__(self, tokens, path):
        self.tokens, self.i, self.path = tokens, 0, path

    # -- helpers --
    @property
    def tok(self):
        return self.tokens[self.i]

    def peek(self, offset=1):
        return self.tokens[min(self.i + offset, len(self.tokens) - 1)]

    def at(self, value, offset=0):
        token = self.peek(offset) if offset else self.tok
        return token.kind in ('op', 'ident') and token.value == value

    def advance(self):
        token = self.tok
        if token.kind != 'eof':
            self.i += 1
        return token

    def fail(self, message):
        raise JavaSyntaxError(message, self.tok.line)

    def expect(self, value):
        if not self.at(value):
            self.fail(f"expected '{value}', found '{self.tok.value or 'the end of the file'}'")
        return self.advance()

    def ident(self):
        if self.tok.kind != 'ident':
            self.fail(f"expected a name, found '{self.tok.value or 'the end of the file'}'")
        return self.advance().value

    def qualified_name(self):
        name = self.ident()
        while self.at('.') and self.peek().kind == 'ident':
            self.advance()
            name += '.' + self.ident()
        return name

    def skip_balanced(self):
        """From an opening (, { or [ past its closing one."""
        stack = [_OPEN[self.advance().value]]
        while stack:
            token = self.advance()
            if token.kind == 'eof':
                self.fail(f"'{stack[-1]}' expected before the end of the file")
            if token.kind == 'op':
                if token.value in _OPEN:
                    stack.append(_OPEN[token.value])
                elif token.value in (')', '}', ']'):
                    if token.value != stack[-1]:
                        raise JavaSyntaxError(f"'{stack[-1]}' expected, found '{token.value}'", token.line)
                    stack.pop()

    # -- compilation unit --
    def unit(self):
        package, imports, types = '', [], []
        start = self.i
        while self.at('@') and not self.at('interface', 1):
            self.annotation()  # a package's own annotations (package-info.java) - or the first class's
        if not self.at('package'):
            self.i = start
        if self.at('package'):
            self.advance()
            package = self.qualified_name()
            self.expect(';')
        while self.at('import'):
            self.advance()
            static = self.at('static')
            if static:
                self.advance()
            name = self.qualified_name()
            if self.at('.') and self.at('*', 1):
                self.advance()
                self.advance()
                name += '.*'
            self.expect(';')
            imports.append(('static ' if static else '') + name)
        while self.tok.kind != 'eof':
            if self.at(';'):
                self.advance()
                continue
            if self.at('module') or self.at('open') and self.at('module', 1):
                return package, imports, types  # module-info.java declares no types
            decl = self.member(None)
            if not isinstance(decl, TypeDecl):
                self.fail('expected a class, interface, record or enum')
            types.append(decl)
        for decl in _walk(types):
            decl.package, decl.imports, decl.path = package, imports, self.path
        return package, imports, types

    # -- annotations and expressions --
    def annotation(self):
        self.expect('@')
        name = self.qualified_name().rsplit('.', 1)[-1]
        args = {}
        if self.at('('):
            self.advance()
            if not self.at(')'):
                if self.tok.kind == 'ident' and self.at('=', 1):
                    while True:
                        key = self.ident()
                        self.expect('=')
                        args[key] = self.element_value()
                        if not self.at(','):
                            break
                        self.advance()
                else:
                    args['value'] = self.element_value()
            self.expect(')')
        return Annotation(name, args)

    def element_value(self):
        if self.at('@'):
            return self.annotation()
        if self.at('{'):
            self.advance()
            values = []
            while not self.at('}'):
                values.append(self.element_value())
                if self.at(','):
                    self.advance()
                elif not self.at('}'):
                    self.fail("expected ',' or '}' in an array of values")
            self.advance()
            return values
        return self.expression((',', ')', '}'))

    def expression(self, stops):
        """A constant expression up to one of `stops` (not consumed) - or Unresolved for anything else."""
        start = self.i
        parts = [self.operand()]
        while self.at('+'):
            self.advance()
            parts.append(self.operand())
        if not (self.tok.kind == 'op' and self.tok.value in stops) or any(isinstance(p, Unresolved) for p in parts):
            while not (self.tok.kind == 'op' and self.tok.value in stops) and self.tok.kind != 'eof':
                if self.tok.kind == 'op' and self.tok.value in _OPEN:
                    self.skip_balanced()
                elif self.tok.kind == 'op' and self.tok.value in (')', '}', ']'):
                    break
                else:
                    self.advance()
            return Unresolved(' '.join(t.value for t in self.tokens[start:self.i]))
        if len(parts) == 1:
            return parts[0]
        if all(isinstance(p, str) for p in parts):
            return ''.join(parts)
        return Concat(parts)

    def operand(self):
        token = self.tok
        if token.kind == 'string':
            self.advance()
            return token.value
        if token.kind == 'number':
            self.advance()
            return _number(token.value)
        if token.kind == 'op' and token.value == '-' and self.peek().kind == 'number':
            self.advance()
            value = _number(self.advance().value)
            return -value if isinstance(value, (int, float)) else Unresolved('-' + str(value))
        if token.kind == 'op' and token.value == '(':
            self.advance()
            inner = self.expression((')',))
            self.expect(')')
            return inner
        if token.kind == 'ident':
            if token.value in ('true', 'false'):
                self.advance()
                return token.value == 'true'
            if token.value == 'null':
                self.advance()
                return None
            name = self.qualified_name()
            if name.endswith('.class'):
                return ClassLiteral(name[:-6])
            if self.at('.') and self.at('class', 1):
                self.advance()
                self.advance()
                return ClassLiteral(name)
            if self.at('('):  # a call: not a constant
                return Unresolved(name)
            return Ref(name)
        return Unresolved(token.value)

    # -- types --
    def type(self):
        while self.at('@'):
            self.annotation()  # type annotations (@NonNull String) say nothing a query needs
        if self.at('?'):
            self.advance()
            if self.at('extends') or self.at('super'):
                bound = self.advance().value
                inner = self.type()
                return inner if bound == 'extends' else None
            return None
        name = self.ident()
        args = self.type_args()
        while self.at('.') and self.peek().kind == 'ident':
            self.advance()
            name += '.' + self.ident()
            args = self.type_args() or args
        dims = 0
        while self.at('[') and self.at(']', 1):
            self.advance()
            self.advance()
            dims += 1
        return TypeRef(name, args, dims)

    def type_args(self):
        if not self.at('<'):
            return []
        self.advance()
        args = []
        while not self.at('>'):
            args.append(self.type())
            if self.at(','):
                self.advance()
            elif not self.at('>'):
                self.fail("expected ',' or '>' in type arguments")
        self.advance()
        return args

    def type_params(self):
        """`<T extends Comparable<T>, U>` - the names."""
        if not self.at('<'):
            return []
        self.advance()
        names = []
        while not self.at('>'):
            while self.at('@'):
                self.annotation()
            names.append(self.ident())
            if self.at('extends'):
                self.advance()
                self.type()
                while self.at('&'):
                    self.advance()
                    self.type()
            if self.at(','):
                self.advance()
        self.advance()
        return names

    # -- declarations --
    def modifiers(self):
        annotations, modifiers, doc, line = [], set(), self.tok.doc, self.tok.line
        while True:
            if self.at('@') and not self.at('interface', 1):
                annotations.append(self.annotation())
            elif self.tok.kind == 'ident' and self.tok.value in _MODIFIERS and not self.at(':', 1):
                modifiers.add(self.advance().value)
            elif self.at('non') and self.at('-', 1) and self.at('sealed', 2):
                for _ in range(3):
                    self.advance()
            else:
                return annotations, modifiers, doc, line

    def member(self, outer):
        annotations, modifiers, doc, line = self.modifiers()
        if self.at('class') or self.at('interface') or self.at('enum') or (self.at('@') and self.at('interface', 1)) \
                or (self.at('record') and self.peek().kind == 'ident' and (self.at('(', 2) or self.at('<', 2))):
            return self.type_decl(outer, annotations, modifiers, doc, line)
        if self.at('{'):  # an initializer block
            self.skip_balanced()
            return None
        type_params = self.type_params()
        if outer is not None and self.tok.kind == 'ident' and self.tok.value == outer.name and self.at('(', 1):
            name = self.advance().value  # a constructor
            return self.method_rest(Method(name, annotations, modifiers, doc, line, None, [], type_params))
        if outer is not None and outer.kind == 'record' and self.tok.value == outer.name and self.at('{', 1):
            self.advance()  # a record's compact constructor
            self.skip_balanced()
            return None
        returns = self.type()
        name = self.ident()
        if self.at('('):
            return self.method_rest(Method(name, annotations, modifiers, doc, line, returns, [], type_params))
        fields = []
        while True:
            dims = 0
            while self.at('['):
                self.advance()
                self.expect(']')
                dims += 1
            ftype = TypeRef(returns.name, returns.args, returns.dims + dims) if dims else returns
            value = None
            if self.at('='):
                self.advance()
                value = self.initializer()
            fields.append(Field(name, annotations, set(modifiers), doc, line, ftype, value))
            if self.at(';'):
                self.advance()
                return fields
            self.expect(',')
            name = self.ident()

    def initializer(self):
        """A field's initializer: a constant if it is one, else skipped to its declarator's end - a ',' that a
        declarator follows (`a = 1, b = 2`), or ';'. Generic arguments hold commas too (`new HashMap<A, B>()`)."""
        start = self.i
        if self.at('{'):
            self.skip_balanced()
            return Unresolved('{...}')
        value = self.expression((';', ','))
        while not self.at(';'):
            if self.tok.kind == 'eof':
                self.fail("';' expected")
            if self.at(',') and self.peek().kind == 'ident' and (self.at('=', 2) or self.at(',', 2)
                                                                    or self.at(';', 2) or self.at('[', 2)):
                break
            if self.tok.kind == 'op' and self.tok.value in _OPEN:
                self.skip_balanced()
            else:
                self.advance()
            value = Unresolved(' '.join(t.value for t in self.tokens[start:self.i]))
        return value

    def method_rest(self, method):
        self.expect('(')
        while not self.at(')'):
            annotations, _, _, _ = self.modifiers()
            ptype = self.type()
            varargs = False
            if self.at('...'):
                self.advance()
                varargs = True
                ptype = TypeRef(ptype.name, ptype.args, ptype.dims + 1)
            if self.at('this'):  # a receiver parameter
                self.advance()
            else:
                name = self.ident()
                while self.at('['):
                    self.advance()
                    self.expect(']')
                    ptype = TypeRef(ptype.name, ptype.args, ptype.dims + 1)
                method.params.append(Param(name, ptype, annotations, varargs))
            if self.at(','):
                self.advance()
            elif not self.at(')'):
                self.fail("expected ',' or ')' in a parameter list")
        self.advance()
        while self.at('['):  # int foo()[] - legal, and rare
            self.advance()
            self.expect(']')
        if self.at('throws'):
            self.advance()
            self.type()
            while self.at(','):
                self.advance()
                self.type()
        if self.at('default'):  # an annotation's element default
            self.advance()
            if self.at('@'):
                self.annotation()
            elif self.at('{'):
                self.element_value()
            else:
                self.expression((';',))
        if self.at('{'):
            self.skip_balanced()
            method.has_body = True
        else:
            self.expect(';')
        return method

    def type_decl(self, outer, annotations, modifiers, doc, line):
        if self.at('@'):
            self.advance()
            self.advance()
            kind = 'annotation'
        else:
            kind = self.advance().value
        decl = TypeDecl(self.ident(), annotations, modifiers, doc, line, kind=kind, outer=outer)
        decl.type_params = self.type_params()
        if kind == 'record':
            self.expect('(')
            while not self.at(')'):
                annotations, _, _, _ = self.modifiers()
                ctype = self.type()
                if self.at('...'):
                    self.advance()
                    ctype = TypeRef(ctype.name, ctype.args, ctype.dims + 1)
                decl.components.append(Param(self.ident(), ctype, annotations))
                if self.at(','):
                    self.advance()
            self.advance()
        while self.tok.kind == 'ident' and self.tok.value in ('extends', 'implements', 'permits'):
            word = self.advance().value
            target = decl.extends if word == 'extends' else decl.implements if word == 'implements' else []
            target.append(self.type())
            while self.at(','):
                self.advance()
                target.append(self.type())
        self.expect('{')
        if kind == 'enum':
            self.enum_constants(decl)
        self.body(decl)
        return decl

    def enum_constants(self, decl):
        while not self.at(';') and not self.at('}'):
            self.modifiers()
            decl.constants.append(self.ident())
            if self.at('('):
                self.skip_balanced()
            if self.at('{'):
                self.skip_balanced()
            if self.at(','):
                self.advance()
            elif not self.at(';') and not self.at('}'):
                self.fail("expected ',', ';' or '}' after an enum constant")
        if self.at(';'):
            self.advance()

    def body(self, decl):
        while not self.at('}'):
            if self.tok.kind == 'eof':
                self.fail(f"'}}' expected to close {decl.name}")
            if self.at(';'):
                self.advance()
                continue
            found = self.member(decl)
            if isinstance(found, TypeDecl):
                decl.types.append(found)
            elif isinstance(found, Method):
                decl.methods.append(found)
            elif isinstance(found, list):
                decl.fields.extend(found)
        self.advance()


def _number(text):
    plain = text.replace('_', '').rstrip('lLfFdD') if not text.lower().startswith('0x') else text.replace('_', '')
    try:
        if plain.lower().startswith('0x'):
            return int(plain.rstrip('lL'), 16)
        if plain.lower().startswith('0b'):
            return int(plain[2:], 2)
        return float(plain) if any(c in plain for c in '.eE') else int(plain)
    except ValueError:
        return Unresolved(text)


def _walk(types):
    for decl in types:
        yield decl
        yield from _walk(decl.types)


def parse(source, path=''):
    """The type declarations in one file's text, each knowing its package and imports - nested ones under `types`.
    Raises JavaSyntaxError."""
    _, _, types = _Parser(tokenize(source), path).unit()
    return types


def all_types(types):
    """Every declaration, nested ones included."""
    return list(_walk(types))
