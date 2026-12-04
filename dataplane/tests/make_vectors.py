"""Write params_vectors.jsonl (one case per line): what Python's params.resolve() makes of many definitions and
supplied values - the reference the data plane's own parameter rules (dataplane/src/params.rs) are tested against,
and its response cache's keys (dataplane/src/cache.rs): `cache_key`, the values resolved as json.dumps() writes them.
Where the data plane binds a value it must be Python's exactly; where Python refuses, the data plane must forward.

    .venv/bin/python dataplane/tests/make_vectors.py

Values are tagged so a float 5.0 and an int 5 stay apart: ["int", "5"], ["float", "5.0"], ["str", s], ["bool", b],
["null"]; a list parameter's checked items ["list", [tags]], an array no list parameter checked ["array", [tags]]. A
supplied value is the text the request carried - a query-string value, a JSON body's value as JSON, or every value a
query string gives a list parameter's name (`url_all`: app._run_saved() reads them with getlist()).
"""
import itertools
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from queryapigate import params  # noqa: E402
from queryapigate.errors import ApiError  # noqa: E402

SPECS = [
    'int', 'float', 'str', 'bool', 'INT', 'integer', 'number', 'string', 'boolean', 'nonsense', '',
    {}, {'type': None}, {'type': 5}, {'type': 'int', 'unknown_rule': 1},
    {'type': 'int', 'required': False}, {'type': 'int', 'required': 'no'}, {'type': 'int', 'default': 7},
    {'type': 'int', 'default': '7'}, {'type': 'int', 'default': 7.5}, {'type': 'int', 'default': None},
    {'type': 'int', 'default': 7, 'required': True}, {'type': 'int', 'default': 7, 'required': False},
    {'type': 'int', 'min': 1, 'max': 10}, {'type': 'int', 'min': 1.5}, {'type': 'int', 'min': 10, 'max': 1},
    {'type': 'int', 'min': True}, {'type': 'int', 'min': '1'},
    {'type': 'float', 'min': -1, 'max': 1.25}, {'type': 'float', 'enum': [1, 2.5, '3']},
    {'type': 'int', 'enum': [1, 2, 3]}, {'type': 'int', 'enum': ['1', '2']}, {'type': 'int', 'enum': [1.0]},
    {'type': 'int', 'enum': []}, {'type': 'str', 'enum': ['G', 'PG', 'R']}, {'type': 'str', 'enum': [1]},
    {'enum': [1, 'a', True]}, {'enum': [None]},
    {'type': 'str', 'min_length': 2, 'max_length': 4}, {'type': 'str', 'min_length': 2.0},
    {'type': 'str', 'min_length': -1}, {'type': 'str', 'min_length': 5, 'max_length': 2},
    {'type': 'int', 'min_length': 2}, {'min': 0, 'min_length': 1},
    {'type': 'str', 'pattern': '[A-Z]+'}, {'type': 'str', 'description': 'd'}, {'type': 'str', 'description': 5},
    {'type': 'str', 'example': 'x'}, {'type': 'int', 'example': 'x'}, {'type': 'int', 'example': 3, 'max': 2},
    {'type': 'str', 'embed': False}, {'type': 'str', 'embed': True}, {'type': 'str', 'from_claim': 'sub'},
    {'type': 'bool', 'default': 'yes'}, {'type': 'bool', 'default': 1}, {'type': 'str', 'default': 'PG',
                                                                         'enum': ['G', 'PG']},
    {'type': 'str', 'default': 'X', 'enum': ['G', 'PG']}, {'type': 'float', 'default': 1},
    5, None, ['int'],
]

URL_VALUES = ['5', '-5', '+5', '007', ' 5', '5 ', '1_000', '٣', '5.0', '5.5', '1e3', '.5', '5.', '-0', 'inf',
              'nan', '1e999', '9223372036854775807', '9223372036854775808', '-9223372036854775809', 'true',
              'TRUE', ' yes ', 'No', '0', '1', 'maybe', '', 'PG', 'G', 'abc', 'abcde', 'ab', 'é', 'Ünï', "O'Brien",
              'a\\b', 'x' * 3, '2.5', '3', '1.0', 'TRUE ', '١']
BODY_VALUES = ['5', '-5', '5.0', '5.5', '1e3', '1E3', '-0.0', '0', '1', 'true', 'false', 'null', '"5"', '"PG"',
               '"abc"', '""', '[1]', '{"a": 1}', '9223372036854775807', '9223372036854775808',
               '123456789012345678901234567890', '1e400', '2.5', '3', '1.0', '"é"', '0.1', '1e-7',
               '100000000000000000.0']


# `pattern` (re.fullmatch): the data plane checks the syntax Python's re and the regex crate read alike, on printable
# ASCII values, and forwards the rest. The patterns it serves against every value; the ones the two engines could read
# differently, which it declines whatever the value (params.rs tests that list too), against a few.
PATTERNS = [
    r'\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?', r'\[\d{1,19}(,\d{1,19}){0,999}\]', r'[A-Z]+', r'[A-Za-z ]+', r'\w+',
    r'\W+', r'\s*\S+\s*', r'\D+', r'.*', r'.+', r'a|b|cd', r'(ab)+', r'(?:ab)+c?', r'^\d+$', r'\d+$',
    r'^[^,]+(,[^,]+)*$',
    r'[\w.-]+@[\w.-]+', r'\+44 7700 9\d{5}', r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', r'x{2,}',
    r'x{2}', r'x{1,2}?', r'a*?b', r'\.', r'\$', r'\\', r'a\-b', r'[\-a]+', r'[]a]+', r'[^]a]+', r'\t|\n|\r|\f|\v',
    r'a\nb', r'.', r'(a|ab)(c|bcd)(d*)', r'\#\%\ ', r'%_', r'', r'[a-c]{0,3}', r'a$', r'a|b$',
]
DECLINED_PATTERNS = [  # read differently, or not alike for sure
    r'x{,2}', r'a*+a', r'a++', r'(?>a+)b', r'(?i)abc', r'(?a)\w+', r'(?x) a b', r'(?s).+', r'(?m)^a$', r'[[:alpha:]]+',
    r'[a-z&&[^aeiou]]+', r'[a--b]+', r'[a~~b]+', r'[a[b]]+', r'\<a', r'a\>', r'\bab\b', r'\Aab\Z', r'(a)\1',
    r'(?=a)a', r'(?!b).', r'(?P<n>a)(?P=n)', r'\x41', r'\u0041', r'\N{LATIN SMALL LETTER A}', r'a$\n', r'é+', r'[é]',
    r'a{ 2}', r'{2}', r'a{x}', r'a)(b', r'(a', r'a**', r'\_', r'\0', r'\z', r'[\b]', r'\p{L}', r'a{2}{3}', r'x' * 501,
]
PATTERN_VALUES = ['2024-01-02', '2024-01-02 03:04:05', '2024-1-2', '2024-01-02x', '２０２４-01-02', '٢٠٢٤-01-02',
                  '2024-01-02\n', '\n', '', 'abc', 'ABC', 'Abc', 'ab', 'abab', 'ababc', 'abc\n', 'a\nb', 'aaa', 'aa',
                  'a', 'b', 'cd', 'x', 'xx', 'xxx', '[1]', '[1,2,3]', '[1, 2]', '[]', 'word', 'a b', ' a ', '\t',
                  '\x0b', '\x1c', '\x1f', 'a\x1cb', '\x85', '\xa0', 'é', 'éé', 'É', 'ﬀ', 'K', 'ſ', '+44 7700 912345',
                  'user@example.com', '0948d56f-fc1f-493d-856f-d5bdfeb269a2', '123', '١٢٣', '¹²³', 'a$', '$', '\\',
                  '.', 'a-b', '-', ']', 'a]', 'A', 'a\x00', '%', '#% ', '%_', ' ', 'abcd', 'abcbcd', 'x' * 30]
# A list parameter (experimental): its own rules, then its value rules on each item
LIST_SPECS = [
    {'type': 'list', 'items': 'int'}, {'type': 'list', 'items': 'float'}, {'type': 'list', 'items': 'str'},
    {'type': 'LIST', 'items': 'INT'}, {'type': 'array', 'items': 'integer'}, {'type': 'list'},
    {'type': 'list', 'items': 'bool'}, {'type': 'list', 'items': 5}, {'type': 'list', 'items': 'list'},
    {'type': 'int', 'items': 'int'}, {'type': 'int', 'max_items': 3},
    {'type': 'list', 'items': 'int', 'min_items': 2, 'max_items': 3}, {'type': 'list', 'items': 'int', 'min_items': 0},
    {'type': 'list', 'items': 'int', 'max_items': 1001},
    {'type': 'list', 'items': 'int', 'min_items': 3, 'max_items': 2},
    {'type': 'list', 'items': 'int', 'max_items': 2.0}, {'type': 'list', 'items': 'int', 'max_items': True},
    {'type': 'list', 'items': 'int', 'min': 1, 'max': 10}, {'type': 'list', 'items': 'str', 'min_length': 2},
    {'type': 'list', 'items': 'int', 'min_length': 2}, {'type': 'list', 'items': 'str', 'pattern': r'\d+'},
    {'type': 'list', 'items': 'str', 'enum': ['a', 'b']}, {'type': 'list', 'items': 'int', 'enum': [1, 2]},
    {'type': 'list', 'items': 'int', 'enum': [[1]]}, {'type': 'list', 'items': 'int', 'default': [1, 2]},
    {'type': 'list', 'items': 'int', 'default': []}, {'type': 'list', 'items': 'int', 'default': '1'},
    {'type': 'list', 'items': 'int', 'default': ['1']}, {'type': 'list', 'items': 'int', 'required': False},
    {'type': 'list', 'items': 'int', 'example': [3]}, {'type': 'list', 'items': 'int', 'example': 3},
    {'type': 'list', 'items': 'str', 'embed': True}, {'type': 'list', 'items': 'str', 'embed': False},
    {'type': 'list', 'items': 'str', 'from_claim': 'sub'}, 'list', 'array',
]
LIST_URL = [['1'], ['1', '2', '3'], ['1', 'x'], ['5', '-5', '+5', '007'], [' 5'], ['1_000'], ['a', 'b'], ['ab', 'c'],
            ['1'] * 4, ['2.5', '1e3'], [''], ['٣'], ['12', '34'], ['x' * 1001]]
LIST_BODY = ['[1]', '[1,2,3]', '[]', '["1","2"]', '[1,"x"]', '[1.5]', '[1,2,3,4]', '[null]', '[[1]]', '[{"a":1}]',
             '["a","b"]', '["c"]', '[true]', '1', '"1"', 'null', '[9223372036854775808]', '[1.0]', '[2.5,3]',
             '["12","3"]', '[-5]', '[1e400]']
LONG_LIST = '[' + ','.join(str(n) for n in range(1, 400)) + ']'  # pli_by_ids' kind of value, near its max_length


def tag(value):
    if value is None:
        return ['null']
    if isinstance(value, bool):
        return ['bool', value]
    if isinstance(value, int):
        return ['int', str(value)]
    if isinstance(value, float):
        return ['float', repr(value)]
    if isinstance(value, str):
        return ['str', value]
    if isinstance(value, tuple):
        return ['list', [tag(item) for item in value]]
    if isinstance(value, list):
        return ['array', [tag(item) for item in value]]
    return ['other', repr(value)]


def outcome(declared, supplied, used):
    values = {name: value for name, value in supplied}
    try:
        resolved = params.resolve(declared, values, used=used)
    except ApiError as error:
        return {'error': error.code}
    # `cache_key`: every value as the response cache keys a call by them (cache.ResponseCache.key(), ADR 0036)
    return {'values': {name: tag(value) for name, value in resolved.items() if name in used},
            'cache_key': json.dumps(resolved, sort_keys=True, default=str)}


def valid(declared):
    """Whether the definitions pass the validation a query is saved through - the only ones the API can store."""
    try:
        params.parse_definitions(declared)
    except ApiError:
        return False
    return True


def cases():
    for spec in SPECS:
        declared = {'p': spec}
        yield {'declared': declared, 'supplied': [], 'used': ['p']}
        yield {'declared': declared, 'supplied': [], 'used': []}  # declared, but the SQL doesn't use it
        for raw in URL_VALUES:
            yield {'declared': declared, 'supplied': [{'name': 'p', 'from': 'url', 'raw': raw}], 'used': ['p']}
        for raw in BODY_VALUES:
            yield {'declared': declared, 'supplied': [{'name': 'p', 'from': 'body', 'raw': raw}], 'used': ['p']}
    for pattern in PATTERNS + DECLINED_PATTERNS:
        served = pattern in PATTERNS
        for raw in (PATTERN_VALUES + [LONG_LIST] if served else ['abc', 'a', '2024-01-02']):
            yield {'declared': {'p': {'type': 'str', 'pattern': pattern}},
                   'supplied': [{'name': 'p', 'from': 'url', 'raw': raw}], 'used': ['p']}
        for raw in ('"abc"', '5', 'true'):  # untyped: a number and a boolean skip the pattern, in both
            yield {'declared': {'p': {'pattern': pattern}}, 'supplied': [{'name': 'p', 'from': 'body', 'raw': raw}],
                   'used': ['p']}
    digits = {'type': 'str', 'pattern': r'\d+'}
    for spec in ({**digits, 'default': '7'}, {**digits, 'default': 'x'}, {**digits, 'example': '12'},
                 {**digits, 'example': 'x'},
                 {'type': 'str', 'pattern': r'[A-Z]+', 'enum': ['AB', 'cd']}, {'type': 'int', 'pattern': r'\d+'},
                 {'type': 'str', 'pattern': 5}, {**digits, 'min_length': 2, 'max_length': 3},
                 {**digits, 'required': False}):
        declared = {'p': spec}
        yield {'declared': declared, 'supplied': [], 'used': ['p']}
        for raw in ('7', '12', '1234', 'x', 'AB', 'cd', ''):
            yield {'declared': declared, 'supplied': [{'name': 'p', 'from': 'url', 'raw': raw}], 'used': ['p']}
    # undeclared parameters pass through untouched; several at once, and the body overriding the URL
    for raw in BODY_VALUES:
        yield {'declared': {}, 'supplied': [{'name': 'q', 'from': 'body', 'raw': raw}], 'used': ['q']}
    for a, b in itertools.product(('5', 'x'), ('6', '"y"')):
        yield {'declared': {'p': 'int', 'q': 'str'},
               'supplied': [{'name': 'p', 'from': 'url', 'raw': a}, {'name': 'q', 'from': 'url', 'raw': 'u'},
                            {'name': 'p', 'from': 'body', 'raw': b}], 'used': ['p', 'q']}
    for spec in LIST_SPECS:
        declared = {'p': spec}
        yield {'declared': declared, 'supplied': [], 'used': ['p']}
        for raw in LIST_URL:
            yield {'declared': declared, 'supplied': [{'name': 'p', 'from': 'url_all', 'raw': raw}], 'used': ['p']}
        for raw in LIST_BODY:
            yield {'declared': declared, 'supplied': [{'name': 'p', 'from': 'body', 'raw': raw}], 'used': ['p']}
    # the body's array over the query string's values, and a list beside a scalar
    yield {'declared': {'p': {'type': 'list', 'items': 'int'}, 'q': 'int'},
           'supplied': [{'name': 'p', 'from': 'url_all', 'raw': ['1', '2']}, {'name': 'q', 'from': 'url', 'raw': '3'},
                        {'name': 'p', 'from': 'body', 'raw': '[4]'}], 'used': ['p', 'q']}
    yield {'declared': 'not an object', 'supplied': [{'name': 'p', 'from': 'url', 'raw': 'x'}], 'used': ['p']}
    yield {'declared': None, 'supplied': [], 'used': []}


def main():
    vectors = []
    for case in cases():
        supplied = [(s['name'], json.loads(s['raw']) if s['from'] == 'body' else s['raw']) for s in case['supplied']]
        vectors.append({**case, 'valid': valid(case['declared']),
                        'expected': outcome(case['declared'], supplied, set(case['used']))})
    path = Path(__file__).parent / 'params_vectors.jsonl'
    path.write_text(''.join(json.dumps(v, ensure_ascii=False, separators=(',', ':')) + '\n' for v in vectors))
    errors = sum('error' in v['expected'] for v in vectors)
    print(f'{len(vectors)} cases ({errors} refused by Python) -> {path}')


if __name__ == '__main__':
    main()
