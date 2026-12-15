#!/usr/bin/env python3
"""Query steps (ADR 0040): what saving a record and its children costs, four ways - a person and N contacts, the form
submit the ADR was written for.

- **steps, batched**: one call; the person's insert gives its id, the contacts go as one multi-row INSERT.
- **steps, item by item**: one call; a contact step written so it can't be batched (`INSERT ... SELECT`), one INSERT
  per contact - what the batching saves.
- **writable CTE**: one call, one statement (`WITH p AS (INSERT ... RETURNING id) INSERT INTO contact ... FROM p,
  jsonb_to_recordset(...)`) - PostgreSQL only, the fastest way there is today.
- **separate calls**: insert the person, look its id up by email, then one call per contact: N + 2 calls, and not
  atomic - a failure part-way leaves the person without some contacts. What a client does without steps.

One client, one call after another, over a kept-alive HTTP connection to gunicorn (one gthread worker, as
production runs it), the server and the client each pinned to their own cores. Every variant answers with the
person's id; the row counts are checked at the end. Real HTTP, real database.

Run manually, never from CI. Needs gunicorn, a reachable database (see benchmarks/README.md; sqlite needs nothing),
and, for numbers that mean anything on a laptop, AC power and the performance power profile.
"""
import argparse
import http.client
import json
import os
import platform
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parent.parent))

from common import get_connection_details, native_close, native_connect  # noqa: E402,I001
from queryapigate import __version__ as queryapigate_version  # noqa: E402,I001

RESULTS_DIR = Path(__file__).parent / 'results'
PORT = 18761
KINDS = ('phone', 'address', 'email')
AUTO_ID = {'postgres': 'SERIAL PRIMARY KEY', 'mysql': 'INT AUTO_INCREMENT PRIMARY KEY',
           'sqlite': 'INTEGER PRIMARY KEY'}
INSERT_PERSON = 'INSERT INTO bench_steps_person (full_name, email) VALUES (:full_name, :email)'
INSERT_CONTACT = ('INSERT INTO bench_steps_contact (person_id, kind, detail) '
                  'VALUES (:person.id, :contact.kind, :contact.detail)')
# The same insert, as a SELECT: not a plain INSERT ... VALUES, so steps.batch_parts() leaves it one per item
INSERT_CONTACT_ONE_BY_ONE = ('INSERT INTO bench_steps_contact (person_id, kind, detail) '
                             'SELECT :person.id, :contact.kind, :contact.detail')
CONTACTS = {'type': 'list', 'min_items': 0, 'max_items': 1000,
            'items': {'kind': {'type': 'str', 'enum': list(KINDS)}, 'detail': {'type': 'str', 'max_length': 200}}}
PERSON = {'full_name': 'str', 'email': 'str'}


def person_steps(dialect):
    if dialect == 'mysql':  # no RETURNING: the id from a step of its own
        return [{'name': 'insert_person', 'sql': INSERT_PERSON, 'returns': 'none'},
                {'name': 'person', 'sql': 'SELECT LAST_INSERT_ID() AS id', 'returns': 'one'}]
    return [{'name': 'person', 'sql': INSERT_PERSON + ' RETURNING id', 'returns': 'one'}]


def definitions(dialect):
    """{name: the saved query's body} for every variant this dialect runs."""
    out = {
        'register_batched': {'steps': person_steps(dialect) + [
            {'name': 'contacts', 'sql': INSERT_CONTACT, 'for_each': 'contacts', 'as': 'contact', 'returns': 'none'}],
            'result': 'person', 'parameters': {**PERSON, 'contacts': CONTACTS}},
        'register_one_by_one': {'steps': person_steps(dialect) + [
            {'name': 'contacts', 'sql': INSERT_CONTACT_ONE_BY_ONE, 'for_each': 'contacts', 'as': 'contact',
             'returns': 'none'}], 'result': 'person', 'parameters': {**PERSON, 'contacts': CONTACTS}},
        'insert_person': {'sql': INSERT_PERSON, 'parameters': PERSON},
        'find_person': {'sql': 'SELECT id FROM bench_steps_person WHERE email = :email ORDER BY id DESC LIMIT 1',
                        'parameters': {'email': 'str'}},
        'insert_contact': {'sql': 'INSERT INTO bench_steps_contact (person_id, kind, detail) '
                                  'VALUES (:person_id, :kind, :detail)',
                           'parameters': {'person_id': 'int', 'kind': 'str', 'detail': 'str'}},
    }
    if dialect == 'postgres':
        out['register_cte'] = {
            'sql': 'WITH p AS (' + INSERT_PERSON + ' RETURNING id), '
                   'c AS (INSERT INTO bench_steps_contact (person_id, kind, detail) '
                   'SELECT p.id, x.kind, x.detail FROM p, jsonb_to_recordset(CAST(:contacts AS jsonb)) '
                   'AS x(kind text, detail text)) SELECT id FROM p',
            'parameters': {**PERSON, 'contacts': 'str'}}
    return out


def ddl(dialect):
    return ['DROP TABLE IF EXISTS bench_steps_contact', 'DROP TABLE IF EXISTS bench_steps_person',
            f'CREATE TABLE bench_steps_person (id {AUTO_ID[dialect]}, full_name VARCHAR(100) NOT NULL, '
            'email VARCHAR(100) NOT NULL)',
            'CREATE INDEX bench_steps_person_email ON bench_steps_person (email)',
            'CREATE TABLE bench_steps_contact (person_id INTEGER NOT NULL, kind VARCHAR(20) NOT NULL, '
            'detail VARCHAR(200) NOT NULL, FOREIGN KEY (person_id) REFERENCES bench_steps_person(id))']


def run_sql(dialect, details, path, statements):
    if dialect == 'sqlite':
        import sqlite3
        conn = sqlite3.connect(path)
        try:
            for sql in statements:
                conn.execute(sql)
            conn.commit()
            return [conn.execute(sql).fetchone() for sql in statements if sql.startswith('SELECT')]
        finally:
            conn.close()
    conn = native_connect(dialect, details)
    try:
        cur = conn.cursor()
        out = []
        for sql in statements:
            cur.execute(sql)
            if sql.startswith('SELECT'):
                out.append(cur.fetchone())
        conn.commit()
        return out
    finally:
        native_close(dialect, conn)


class Gateway:
    """gunicorn serving the working tree's queryapigate - one gthread worker, pinned to `cpus`."""

    def __init__(self, home, cpus, log):
        env = {**os.environ, 'QUERYAPIGATE_HOME': str(home), 'QUERYAPIGATE_ALLOW_WRITES': '1',
               'QUERYAPIGATE_ACCESS_LOG': 'off', 'QUERYAPIGATE_HISTORY_FLUSH_INTERVAL': '1',
               'PYTHONPATH': str(Path(__file__).parent.parent)}
        env.pop('QUERYAPIGATE_API_KEY', None)  # open access: loopback callers only, as this one is
        gunicorn = shutil.which('gunicorn', path=str(Path(sys.executable).parent)) or 'gunicorn'
        cmd = ['taskset', '-c', cpus, gunicorn, '--bind', f'127.0.0.1:{PORT}', '--workers', '1', '--worker-class',
               'gthread', '--threads', '8', '--timeout', '120', '--no-control-socket',
               '-c', 'python:queryapigate.gunicorn_conf', 'queryapigate.app:create_app()']
        self.proc = subprocess.Popen(cmd, env=env, stdout=log, stderr=subprocess.STDOUT)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                urllib.request.urlopen(f'http://127.0.0.1:{PORT}/health', timeout=1)
                return
            except (urllib.error.URLError, ConnectionError):
                time.sleep(0.2)
        self.stop()
        log.flush()
        tail = Path(log.name).read_text()[-2000:]
        raise RuntimeError(f'gunicorn did not become healthy in time:\n{tail}')

    def stop(self):
        self.proc.terminate()
        try:
            self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill()


class Client:
    """One kept-alive HTTP connection: what a backend calling the API does."""

    def __init__(self):
        self.conn = http.client.HTTPConnection('127.0.0.1', PORT, timeout=60)

    def post(self, path, body):
        self.conn.request('POST', path, body=json.dumps(body), headers={'Content-Type': 'application/json'})
        res = self.conn.getresponse()
        data = res.read()
        if res.status not in (200, 201):
            raise RuntimeError(f'POST {path}: HTTP {res.status} {data[:300]!r}')
        return json.loads(data) if data else None


def connection(dialect, details, path):
    """The `bench` connection, as POST /api/v1/connections takes it."""
    if dialect == 'sqlite':
        return {'name': 'bench', 'db': 'sqlite', 'database': path}
    return {'name': 'bench', 'db': dialect, 'host': details['host'], 'port': details.get('port'),
            'user': details.get('user'), 'password': details.get('password', ''), 'database': details['database']}


def save_queries(client, dialect, details, path):
    client.post('/api/v1/connections', connection(dialect, details, path))
    for name, body in definitions(dialect).items():
        client.post('/api/v1/queries', {'name': name, 'description': 'benchmarks/steps.py', 'author': 'benchmarks',
                                        'connection_name': 'bench', 'publish': True, **body})


def contacts_for(n, seq):
    return [{'kind': KINDS[i % len(KINDS)], 'detail': f'contact {i} of person {seq}'} for i in range(n)]


def submit(client, variant, n, seq):
    """One form submit, the variant's way; answers (the person's id, HTTP calls made)."""
    person = {'full_name': f'Person {seq}', 'email': f'p{seq}@example.com'}
    contacts = contacts_for(n, seq)
    if variant in ('steps_batched', 'steps_one_by_one'):
        name = 'register_batched' if variant == 'steps_batched' else 'register_one_by_one'
        rows = client.post(f'/q/{name}', {'params': {**person, 'contacts': contacts}})
        return rows[0]['id'], 1
    if variant == 'cte':
        rows = client.post('/q/register_cte', {'params': {**person, 'contacts': json.dumps(contacts)}})
        return rows[0]['id'], 1
    client.post('/q/insert_person', {'params': person})
    person_id = client.post('/q/find_person', {'params': {'email': person['email']}})[0]['id']
    for contact in contacts:
        client.post('/q/insert_contact', {'params': {'person_id': person_id, **contact}})
    return person_id, n + 2


def pct(values, p):
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(round(p / 100 * (len(ordered) - 1))))]


def measure(client, variant, n, calls, warmup, seq):
    times = []
    for i in range(warmup + calls):
        started = time.perf_counter()
        _, http_calls = submit(client, variant, n, seq + i)
        if i >= warmup:
            times.append((time.perf_counter() - started) * 1000)
    return {'variant': variant, 'n': n, 'calls': calls, 'http_calls': http_calls, 'p50': pct(times, 50),
            'p95': pct(times, 95), 'p99': pct(times, 99), 'mean': statistics.fmean(times),
            'per_second': 1000 / statistics.fmean(times)}


def power_profile():
    try:
        return subprocess.run(['powerprofilesctl', 'get'], capture_output=True, text=True, timeout=5).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return 'unknown'


def git_head():
    try:
        return subprocess.run(['git', 'rev-parse', '--short', 'HEAD'], capture_output=True, text=True,
                              cwd=Path(__file__).parent.parent, timeout=5).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return 'unknown'


def report(dialect, results, args, counts, expected):
    rows = ['| N contacts | Variant | HTTP calls | p50 ms | p95 ms | p99 ms | Submits/s | vs. steps, batched |',
            '|---|---|---|---|---|---|---|---|']
    for n in args.items:
        cell = [r for r in results if r['n'] == n]
        base = next(r for r in cell if r['variant'] == 'steps_batched')['p50']
        for r in cell:
            rows.append(f"| {n} | {r['variant']} | {r['http_calls']} | {r['p50']:.2f} | {r['p95']:.2f} | "
                        f"{r['p99']:.2f} | {r['per_second']:.0f} | {r['p50'] / base:.2f}x |")
    when = datetime.now(timezone.utc).strftime('%Y-%m-%d')
    return '\n'.join([
        f'# Query steps on {dialect} ({when})', '',
        f'`benchmarks/steps.py --dialect {dialect}`: queryapigate {queryapigate_version} (git {git_head()}), '
        f'Python {platform.python_version()}, {platform.processor() or platform.machine()}, power profile '
        f'`{power_profile()}`; gunicorn (1 gthread worker) on CPUs {args.server_cpus}, the client on '
        f'{args.client_cpus}. {args.calls} timed submits per cell after {args.warmup} warm-up, one after another.',
        '', '\n'.join(rows), '',
        f'Rows written: {counts[0]} people and {counts[1]} contacts (expected {expected[0]} and {expected[1]}).', ''])


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('--dialect', choices=('postgres', 'mysql', 'sqlite'), required=True)
    parser.add_argument('--items', type=lambda s: [int(x) for x in s.split(',')], default=[2, 10, 100],
                        help='contacts per submit, comma-separated (default 2,10,100)')
    parser.add_argument('--calls', type=int, default=300, help='timed submits per cell (default %(default)s)')
    parser.add_argument('--warmup', type=int, default=30, help='untimed submits first (default %(default)s)')
    parser.add_argument('--server-cpus', default='0-3', help='taskset list for gunicorn (default %(default)s)')
    parser.add_argument('--client-cpus', default='8-9', help='this process (default %(default)s)')
    parser.add_argument('--out', help='the report file (default benchmarks/results/steps-<dialect>-<date>.md)')
    args = parser.parse_args()
    os.sched_setaffinity(0, {int(c) for part in args.client_cpus.split(',') for c in
                             (range(int(part.split('-')[0]), int(part.split('-')[-1]) + 1))})
    details = get_connection_details(args.dialect)
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        path = str(home / 'bench.db') if args.dialect == 'sqlite' else None
        run_sql(args.dialect, details, path, ddl(args.dialect))
        with open(home / 'gunicorn.log', 'w') as log:
            gateway = Gateway(home, args.server_cpus, log)
            try:
                client = Client()
                save_queries(client, args.dialect, details, path)
                variants = ['steps_batched', 'steps_one_by_one'] + (['cte'] if args.dialect == 'postgres' else []) \
                    + ['separate_calls']
                results, seq, expected = [], 0, [0, 0]
                # Every variant once around before the first timed cell: the first cell measured after the server
                # and the database start was otherwise ~15% slow (MySQL, N=2), whichever variant it was
                for variant in variants:
                    for _ in range(args.warmup):
                        submit(client, variant, args.items[0], seq)
                        seq += 1
                        expected[0] += 1
                        expected[1] += args.items[0]
                for n in args.items:
                    for variant in variants:
                        result = measure(client, variant, n, args.calls, args.warmup, seq)
                        seq += args.calls + args.warmup
                        expected[0] += args.calls + args.warmup
                        expected[1] += (args.calls + args.warmup) * n
                        results.append(result)
                        print(f"N={n:<4} {variant:<17} p50 {result['p50']:8.2f} ms  p95 {result['p95']:8.2f} ms  "
                              f"{result['per_second']:7.0f}/s", flush=True)
            finally:
                gateway.stop()
        people, contacts = run_sql(args.dialect, details, path, ['SELECT COUNT(*) FROM bench_steps_person',
                                                                  'SELECT COUNT(*) FROM bench_steps_contact'])
        counts = (people[0], contacts[0])
        run_sql(args.dialect, details, path, ddl(args.dialect)[:2])
    text = report(args.dialect, results, args, counts, expected)
    if tuple(counts) != tuple(expected):
        print(f'warning: rows written {counts} != expected {tuple(expected)}', file=sys.stderr)
    out = Path(args.out) if args.out else \
        RESULTS_DIR / f"steps-{args.dialect}-{datetime.now(timezone.utc).strftime('%Y-%m-%d')}.md"
    out.write_text(text)
    print(text)
    print(f'Wrote {out}')


if __name__ == '__main__':
    main()
