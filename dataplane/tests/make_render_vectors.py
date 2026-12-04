"""Write render_vectors.jsonl: for typed values on real servers, the exact JSON body Python answers with - through its
driver, masking.apply(), formats.ResultSetDTO and Flask's encoder - beside the column types and raw bytes the data plane
receives for the same statement. The data plane's renderer (dataplane/src/render.rs) must produce the same body, byte
for byte, or decline (and forward); where Python fails, it must decline.

    cargo build --release --manifest-path dataplane/Cargo.toml
    QUERYAPIGATE_DATAPLANE_TEST_POSTGRES=127.0.0.1:55435:postgres:pw:postgres \\
    QUERYAPIGATE_DATAPLANE_TEST_MYSQL=127.0.0.1:55436:root:pw:shop \\
    QUERYAPIGATE_DATAPLANE_TEST_MARIADB=127.0.0.1:55437:root:pw:shop \\
    .venv/bin/python dataplane/tests/make_render_vectors.py
"""
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).parent))
os.environ['QUERYAPIGATE_MASK_KEY'] = 'render-vectors-key'

from flask import Flask  # noqa: E402
from test_forwarding import binary  # noqa: E402
from test_queries import details  # noqa: E402

from queryapigate import dataplane, formats, masking, runners  # noqa: E402
from queryapigate.app import JSONProvider  # noqa: E402

POSTGRES = [
    "5::int2", "-5::int4", "9223372036854775807::int8", "42::oid", "0.1::float4", "0.1::float8", "1e300::float8",
    "'-0'::float8", "'NaN'::float8", "'Infinity'::float8", "'-Infinity'::float8", "1e16::float8", "123.456::float8",
    "3.4028235e38::float4", "5.0::numeric", "0.0000001::numeric", "12345678901234567890.123::numeric",
    "'NaN'::numeric", "1e20::numeric", "-3.14::numeric", "true", "false", "'hello'::text", "'é😀汉'::text",
    "E'q\"\\\\\\n\\t\\x01\\x7f'::text", "''::text", "'a'::char(5)", "'x'::varchar", "'pg_name'::name", "'c'::\"char\"",
    "'\\x48656c6c6f'::bytea", "'\\xff00fe80'::bytea", "''::bytea", "'2024-02-29'::date", "'0001-01-01'::date",
    "'9999-12-31'::date", "'infinity'::date", "'12:34:56'::time", "'12:34:56.5'::time", "'23:59:59.999999'::time",
    "'12:34:56+05:30'::timetz", "'12:34:56.25-08'::timetz", "'2024-01-02 03:04:05'::timestamp",
    "'2024-01-02 03:04:05.678'::timestamp", "'2024-01-02 03:04:05+00'::timestamptz",
    "'2024-07-02 03:04:05.5+00'::timestamptz", "'1 day 02:03:04'::interval", "'-1 hour'::interval",
    "'{\"a\": 1, \"b\": [1.5, \"x\", null, true], \"c\": \"é\"}'::json", "'5'::jsonb", "'\"s\"'::jsonb",
    "'null'::jsonb", "'[1, 2.0, 1e2, -0, 0.1]'::jsonb", "'{\"k\": 12345678901234567890, \"z\": 1, \"a\": 2}'::json",
    "'{\"z\": 1, \"a\": 2}'::jsonb", "'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid", "'10.0.0.1/24'::inet",
    "'12.34'::money", "ARRAY[1,2,3]", "ARRAY['a','b']", "NULL::int", "NULL::text", "'1.5'::real",
]
MYSQL = [
    "CAST(5 AS SIGNED)", "-5", "CAST(18446744073709551615 AS UNSIGNED)", "TRUE", "CAST(0.1 AS FLOAT)",
    "CAST(0.1 AS DOUBLE)", "1e300", "-0.0e0", "CAST(5.0 AS DECIMAL(10,1))", "CAST(0.0000001 AS DECIMAL(10,7))",
    "12345678901234567890.123", "'hello'", "'é😀汉'", "'q\"\\\\\\n\\t'", "''", "CAST('a' AS CHAR(5))",
    "CONVERT('ß' USING latin1)", "BINARY 'abc'", "X'FF00FE80'", "DATE '2024-02-29'", "TIMESTAMP '2024-01-02 03:04:05'",
    "CAST('2024-01-02 03:04:05.678' AS DATETIME(3))", "TIME '12:34:56'", "TIME '-01:00:00'", "TIME '76:00:00'",
    "CAST('12:34:56.5' AS TIME(1))", "CAST('{\"a\": 1, \"b\": [1.5]}' AS JSON)", "JSON_OBJECT('k', 'é')",
    "NULL", "CAST(NULL AS SIGNED)", "1.5", "CAST(2024 AS YEAR)",
    # strings a _bin collation flags BINARY: text to the Python driver, which reads only the binary charset as bytes
    "JSON_UNQUOTE(JSON_EXTRACT('{\"a\": \"é\"}', '$.a'))", "'abc' COLLATE utf8mb4_bin",
]
MYSQL_ONLY = ("CAST('{\"a\": 1, \"b\": [1.5]}' AS JSON)", 'CAST(2024 AS YEAR)')  # MariaDB has neither cast
# MariaDB, through the same `mysql` connection: MySQL's expressions, and the types only it has - UUID (10.7), INET6
# (10.5), INET4 (11.3), JSON (a LONGTEXT with a check) - which the data plane renders as Python does, or declines.
MARIADB = [*(e for e in MYSQL if e not in MYSQL_ONLY), "CAST('123e4567-e89b-12d3-a456-426614174000' AS UUID)",
           "CAST('2001:db8::1' AS INET6)", "CAST('192.0.2.1' AS INET4)", "JSON_OBJECT('k', 'é', 'n', 1.5)",
           "JSON_ARRAY(1, 'a', NULL)"]
MASKED = {  # value -> each action applied to it
    'postgres': ["'jane@example.com'::text", "'@example.com'::text", "'x'::text", "''::text", "'abcd'::text",
                 "'é😀@x'::text", "5::int4", "true", "'\\x41'::bytea", "'\\xff00fe80'::bytea", "''::bytea",
                 "'2024-01-01'::date", "NULL::text",
                 "'a@b@c'::text", "-12.50::numeric", "0.0000001::numeric", "0.00000012::numeric"],
    'mysql': ["'jane@example.com'", "'x'", "''", "5", "BINARY 'ab'", "NULL", "CAST(-12.50 AS DECIMAL(10,2))",
              "CAST(0.0000001 AS DECIMAL(10,7))"],
}
# MySQL's and MariaDB's BIT(n), from a table as no expression has the type: JPA and Hibernate map a boolean to bit(1).
# The driver gives the unsigned integer of its big-endian bytes.
BITS = ["DROP TABLE IF EXISTS render_bits",
        "CREATE TABLE render_bits (id int PRIMARY KEY, b1 bit(1), b8 bit(8), b12 bit(12), b64 bit(64))",
        "INSERT INTO render_bits VALUES (1, b'1', b'10000001', b'111111111111', 0xFFFFFFFFFFFFFFFF), "
        "(2, b'0', b'0', b'0', b'0'), (3, NULL, NULL, NULL, NULL), (4, 1, 1, 256, 9223372036854775808)"]
BIT_CASES = ([(f'SELECT {c} AS v FROM render_bits ORDER BY id', None) for c in ('b1', 'b8', 'b12', 'b64')]
             + [('SELECT b1 AS v FROM render_bits ORDER BY id', [action]) for action in masking.ACTIONS]
             + [('SELECT id, b1 AS active, b64 FROM render_bits ORDER BY id', None)])
SHAPES = {  # several columns: names repeated, as ResultSetDTO._unique() names them
    'postgres': ["1 AS a, 2 AS a, 3 AS a_2", "1 AS \"x y\", 'é' AS \"é\"", "1 AS a, 2 AS b"],
    'mysql': ["1 AS a, 2 AS a, 3 AS a_2", "1 AS `x y`"],
}


def python_body(dialect, settings, sql, actions):
    """Python's response body for `sql`, or None when Python fails on it."""
    try:
        columns, rows = runners.RUNNERS[dialect](settings, sql, {}, 100, 0, True, 30.0)
        if actions:
            columns, rows = masking.apply(list(columns), list(rows), actions)
        result = formats.ResultSetDTO(rows, columns)
        with APP.app_context():
            response = result.to_json()
        return response.get_data(as_text=True)
    except Exception:
        return None


def rust_rows(dialect, settings, sqls):
    body = {'dialect': dialect, 'details': json.dumps(settings), 'requests': [
        {'statement': dataplane.statement(sql, dialect), 'values': {}, 'limit': 100, 'offset': 0, 'timeout': 30.0,
         'search_path': None} for sql in sqls]}
    probe = subprocess.run([str(binary()), '--probe-query'], input=json.dumps(body), capture_output=True, text=True,
                           timeout=120, check=True)
    return json.loads(probe.stdout)


APP = Flask('render-vectors')
APP.json = JSONProvider(APP)


def main():
    vectors = []
    for dialect, env, expressions in (('postgres', 'QUERYAPIGATE_DATAPLANE_TEST_POSTGRES', POSTGRES),
                                      ('mysql', 'QUERYAPIGATE_DATAPLANE_TEST_MYSQL', MYSQL),
                                      ('mysql', 'QUERYAPIGATE_DATAPLANE_TEST_MARIADB', MARIADB)):
        settings = details(env)
        cases = [(f'SELECT {e} AS v', None) for e in expressions]
        cases += [(f'SELECT {e} AS v', [action]) for e in MASKED[dialect] for action in masking.ACTIONS]
        cases += [(f'SELECT {s}', None) for s in SHAPES[dialect]]
        cases += [(f'SELECT {MASKED[dialect][0]} AS e, 7 AS n', ['drop', None])]
        if dialect == 'mysql':
            import mysql.connector
            conn = mysql.connector.connect(**settings, autocommit=True)
            for statement in BITS:
                conn.cursor().execute(statement)
            conn.close()
            cases += BIT_CASES
        results = rust_rows(dialect, settings, [sql for sql, _ in cases])
        for (sql, actions), rust in zip(cases, results, strict=True):
            vectors.append({'dialect': dialect, 'sql': sql, 'actions': actions, 'columns': rust.get('columns'),
                            'hex': rust.get('hex'), 'rust_error': rust.get('error'),
                            'expected': python_body(dialect, settings, sql, actions)})
    path = Path(__file__).parent / 'render_vectors.jsonl'
    path.write_text(''.join(json.dumps(v, ensure_ascii=False, separators=(',', ':')) + '\n' for v in vectors))
    failed = sum(v['expected'] is None for v in vectors)
    print(f'{len(vectors)} cases ({failed} that Python fails on) -> {path}')


if __name__ == '__main__':
    main()
