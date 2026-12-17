"""Security posture (2026-12-01): one page of what could be safer, each with what to change - Apigee's risk assessment,
for what a data API gateway holds.

Every check reads state the server already has - keys, roles, saved queries, connections, administrators, settings - and
never a database, so the page answers at once whatever is reachable. Each says `pass`, `fail` (with the objects it found
and the fix), or `manual`: something only its operator can check, such as what a database account may do. A failure
costs the score points by its severity; the grade follows the score.

What an administrator sees is what they may administer: the checks on keys, roles, queries and connections read the
workspace the request is in, and the server's own (its settings, the administrators) are shown only to a server-wide
role, as alerts are (alerts.collect()).
"""
import re
from datetime import datetime, timedelta

from . import admins, apikeys, config, descriptions, masking, store
from .db import DEFAULT_WORKSPACE
from .scope import using as in_workspace

SEVERITIES = ('critical', 'high', 'medium', 'low')
WEIGHTS = {'critical': 40, 'high': 15, 'medium': 7, 'low': 3}
GRADES = ((90, 'A'), (75, 'B'), (60, 'C'), (40, 'D'), (0, 'F'))
STALE_ADMIN_DAYS = 90

# A column whose name says it holds personal data - a person's name, how to reach them, who they are, what they earn.
# `_id` columns are references (address_id), not the data itself; a bare `name` is as often a product's as a person's.
_PII_NAME = re.compile(
    r'(^|_)(first_?name|last_?name|full_?name|surname|e_?mail|email_address|phone|phone_number|mobile|ssn|'
    r'social_security(_number)?|passport(_number)?|'
    r'national_id|tax_id|date_of_birth|dob|birth_?date|birthday|street|address|address_line\d?|postcode|'
    r'postal_code|zip_?code|iban|card_number|card_no|cc_number|credit_card|cvv|password|passwd|salary)($|_)', re.I)
_PII_TEXT = re.compile(r'\b(pii|personal data|personally identifiable|e-?mail address|phone number|social security|'
                       r'date of birth|home address|card number)\b', re.I)


def _check(check_id, title, severity, status, summary, fix=None, items=(), scope='workspace'):
    return {'id': check_id, 'title': title, 'severity': severity, 'status': status, 'summary': summary,
            'fix': fix, 'items': list(items), 'scope': scope}


def _item(name, kind, note=None):
    """One object a check found: what it is (`kind` - key, role, query, connection, admin, setting) and why."""
    return {'name': name, 'type': kind, 'note': note}


def _plural(n, word, plural=None):
    if n == 1:
        return f'{n} {word}'
    if plural is None:
        plural = word[:-1] + 'ies' if word.endswith('y') and word[-2:-1] not in 'aeiou' else word + 's'
    return f'{n} {plural}'


def _verb(n, one, many):
    """The verb that agrees with a count: _verb(1, 'expires', 'expire')."""
    return one if n == 1 else many


def _parse_time(text):
    try:
        return datetime.strptime(text, '%Y-%m-%d %H:%M:%S') if text else None
    except ValueError:
        return None


def _expired(entry, today):
    try:
        return bool(entry.get('expires_at')) and datetime.strptime(entry['expires_at'], '%Y-%m-%d').date() < today
    except ValueError:
        return False


# ---- The server's own: its settings and administrators (server-wide roles only) ----

def _open_server():
    if apikeys.auth_required():
        return _check('open_server', 'Callers need a credential', 'critical', 'pass',
                      'Every call needs an API key, an administrator token or a signed-in user.', scope='server')
    return _check('open_server', 'Callers need a credential', 'critical', 'fail',
                  'No API key or administrator is configured, so the server answers local callers as an unrestricted '
                  'administrator.', 'Set QUERYAPIGATE_API_KEY, or create an owner, before anyone else can reach it.',
                  [_item('QUERYAPIGATE_API_KEY', 'setting', 'unset')], scope='server')


def _shared_admin_key():
    if not config.api_key():
        return _check('shared_admin_key', 'Administrators sign in as themselves', 'medium', 'pass',
                      'The shared break-glass key (QUERYAPIGATE_API_KEY) is not set.', scope='server')
    owners = [a['name'] for a in admins.list_admins() if a.get('active') and a.get('role') == 'owner']
    if owners:
        return _check('shared_admin_key', 'Administrators sign in as themselves', 'medium', 'fail',
                      'The shared break-glass key is still set, although named owners exist: anyone holding it acts as '
                      'an owner, and the audit log can only call them "admin".',
                      'Once every administrator signs in with their own token, remove QUERYAPIGATE_API_KEY from the '
                      'environment.', [_item('QUERYAPIGATE_API_KEY', 'setting', 'set')], scope='server')
    return _check('shared_admin_key', 'Administrators sign in as themselves', 'low', 'fail',
                  'Everyone who administers this server shares one key, so the audit log can only call them "admin".',
                  'Create a named owner for each person (Access → Administrators), then retire the shared key.',
                  [_item('QUERYAPIGATE_API_KEY', 'setting', 'set')], scope='server')


def _server_rate_limit():
    if config.rate_limit() is not None:
        return _check('server_rate_limit', 'Guessing keys is throttled', 'low', 'pass',
                      f'QUERYAPIGATE_RATE_LIMIT is {config.format_rate_limit(config.rate_limit())} per client.',
                      scope='server')
    return _check('server_rate_limit', 'Guessing keys is throttled', 'low', 'fail',
                  'There is no server-wide rate limit, which is checked before the key - so nothing slows a client '
                  'trying keys.', 'Set QUERYAPIGATE_RATE_LIMIT (e.g. 600/minute), with a burst if you like.',
                  [_item('QUERYAPIGATE_RATE_LIMIT', 'setting', 'unset')], scope='server')


def _stale_admins(now):
    stale = []
    for admin in admins.list_admins():
        if not admin.get('active'):
            continue
        seen = [_parse_time(admin.get('last_seen_at')), _parse_time(admin.get('created_at'))]
        seen += [_parse_time(t.get('last_used_at')) for t in admins.list_tokens(admin['name'])]
        last = max((t for t in seen if t is not None), default=None)
        if last is not None and now - last >= timedelta(days=STALE_ADMIN_DAYS):
            stale.append(_item(admin['name'], 'admin', f"{admin.get('role')}, last active {last:%Y-%m-%d}"))
    if not stale:
        return _check('stale_admins', 'Administrators are still active', 'medium', 'pass',
                      f'Every active administrator was active in the last {STALE_ADMIN_DAYS} days.', scope='server')
    return _check('stale_admins', 'Administrators are still active', 'medium', 'fail',
                  f'{_plural(len(stale), "administrator")} not active in {STALE_ADMIN_DAYS} days: access nobody uses '
                  'is risk without benefit.',
                  'Deactivate the ones who no longer need access (Access → Administrators).', stale, scope='server')


def _mcp_oauth(exposed):
    if not exposed or config.mcp_oauth_enabled():
        summary = ('Agents sign in through your identity provider (OAuth).' if exposed
                   else 'No saved query is exposed over MCP.')
        return _check('mcp_oauth', 'Agents sign in as their users', 'low', 'pass', summary, scope='server')
    are = 'is an MCP tool' if len(exposed) == 1 else 'are MCP tools'
    return _check('mcp_oauth', 'Agents sign in as their users', 'low', 'fail',
                  f'{_plural(len(exposed), "saved query")} {are}, which agents call with API keys: a key pasted into '
                  'an agent is shared by everyone using it.',
                  'Turn on OAuth for the MCP server (QUERYAPIGATE_MCP_AUTH_SERVER), so each agent acts as its user.',
                  [_item(name, 'query') for name in exposed], scope='server')


def _writes_unused(keys, roles, versions):
    if not config.allow_writes():
        return _check('writes_unused', 'Writes are on only when used', 'medium', 'pass',
                      'QUERYAPIGATE_ALLOW_WRITES is off: no caller can write.', scope='server')
    grants = list(keys.values()) + list(roles.values())
    uses = any(entry.get('allow_writes') for entry in grants) or any(
        isinstance(q, dict) and q.get('allow_writes') for entry in grants for q in entry.get('queries') or []
        if entry.get('queries') != apikeys.ALL_QUERIES) or any(data.get('agent_writes') for _, data in versions)
    if uses:
        return _check('writes_unused', 'Writes are on only when used', 'medium', 'pass',
                      'QUERYAPIGATE_ALLOW_WRITES is on, and keys, roles or agent tools here use it.', scope='server')
    return _check('writes_unused', 'Writes are on only when used', 'medium', 'fail',
                  'QUERYAPIGATE_ALLOW_WRITES is on, but no key, role or agent tool in any workspace writes.',
                  'Turn QUERYAPIGATE_ALLOW_WRITES off until something needs to write.',
                  [_item('QUERYAPIGATE_ALLOW_WRITES', 'setting', 'on')], scope='server')


# ---- This workspace's keys, roles, queries and connections ----

def _keys_without_expiry(active):
    found = [_item(name, 'key') for name, entry in active.items() if not entry.get('expires_at')]
    if not found:
        return _check('keys_expire', 'API keys expire', 'low', 'pass', 'Every active API key has an expiry date.')
    n = len(found)
    return _check('keys_expire', 'API keys expire', 'low', 'fail',
                  f'{_plural(n, "active API key")} never {_verb(n, "expires", "expire")}, so a leaked one works until '
                  'someone notices.', 'Give each an expires_at, and rotate it before then (Access → API keys).', found)


def _keys_without_ips(active):
    found = [_item(name, 'key') for name, entry in active.items() if not entry.get('allowed_ips')]
    if not found:
        return _check('keys_pinned', 'API keys are pinned to addresses', 'low', 'pass',
                      'Every active API key is limited to its callers\' addresses.')
    return _check('keys_pinned', 'API keys are pinned to addresses', 'low', 'fail',
                  f'{_plural(len(found), "active API key")} {_verb(len(found), "works", "work")} from any address.',
                  'For a key used from known servers, set allowed_ips to their addresses or ranges.', found)


def _unused_keys(active, now):
    days = config.alert_key_unused_days() or 90
    found = []
    for name, entry in active.items():
        last = _parse_time(entry.get('last_used_at')) or _parse_time(entry.get('created_at'))
        if last is not None and now - last >= timedelta(days=days):
            found.append(_item(name, 'key', f"last used {entry['last_used_at'][:10]}" if entry.get('last_used_at')
                               else f"never used since {entry.get('created_at', '')[:10]}"))
    if not found:
        return _check('keys_used', 'API keys are in use', 'medium', 'pass',
                      f'Every active API key was used in the last {days} days.')
    return _check('keys_used', 'API keys are in use', 'medium', 'fail',
                  f'{_plural(len(found), "active API key")} unused for {days} days or more.',
                  'Revoke the ones nothing needs: an unused credential is risk without benefit.', found)


def _expired_keys(keys, today):
    found = [_item(name, 'key', f"expired {entry['expires_at']}") for name, entry in keys.items()
             if entry.get('active') is not False and _expired(entry, today)]
    if not found:
        return _check('keys_expired', 'Expired keys are revoked', 'low', 'pass', 'No expired key is still active.')
    return _check('keys_expired', 'Expired keys are revoked', 'low', 'fail',
                  f'{_plural(len(found), "expired API key")} still marked active. They no longer work, but '
                  'extending one by mistake would bring it back.', 'Revoke them, or extend the ones still needed.',
                  found)


def _broad_writes(keys, roles):
    if not config.allow_writes():
        return _check('narrow_writes', 'Writes are narrowed', 'high', 'pass',
                      'Writes are off server-wide (QUERYAPIGATE_ALLOW_WRITES).')
    found = [_item(name, kind) for kind, grants in (('key', keys), ('role', roles)) for name, entry in grants.items()
             if entry.get('active') is not False and entry.get('allow_writes') and not entry.get('allowed_write_ops')
             and not entry.get('allowed_tables')]
    if not found:
        return _check('narrow_writes', 'Writes are narrowed', 'high', 'pass',
                      'Every key and role that can write is held to some statements or tables.')
    who = _plural(len(found), 'key or role', 'keys and roles')
    return _check('narrow_writes', 'Writes are narrowed', 'high', 'fail',
                  f'{who} can run any write statement on any table of their connections.',
                  'Set allowed_write_ops (e.g. insert, update) and allowed_tables, or grant writes through specific '
                  'saved queries instead.', found)


def _every_connection(keys, roles):
    found = [_item(name, kind) for kind, grants in (('key', keys), ('role', roles)) for name, entry in grants.items()
             if entry.get('active') is not False and entry.get('connections') == apikeys.ALL_CONNECTIONS]
    if not found:
        return _check('scoped_connections', 'Keys reach only their connections', 'medium', 'pass',
                      'No key or role reaches every connection.')
    who = _plural(len(found), 'key or role', 'keys and roles')
    reach = 'reaches' if len(found) == 1 else 'reach'
    return _check('scoped_connections', 'Keys reach only their connections', 'medium', 'fail',
                  f'{who} {reach} every connection - ad-hoc SQL on each, including connections added later.',
                  'Name the connections each needs, or grant saved queries and collections instead.', found)


def _plaintext_passwords():
    found = [_item(name, 'connection') for name in store.plaintext_password_connections()]
    if not found:
        return _check('passwords_encrypted', 'Stored passwords are encrypted', 'high', 'pass',
                      'No connection keeps a password in plain text.')
    return _check('passwords_encrypted', 'Stored passwords are encrypted', 'high', 'fail',
                  _plural(len(found), 'connection') + ' '
                  + _verb(len(found), 'keeps its password', 'keep their passwords') + ' in the store as plain text.',
                  'Set QUERYAPIGATE_ENCRYPTION_KEY (they are encrypted at the next start), or refer to an environment '
                  'variable or a secrets manager instead.', found)


def _agent_inserts(versions):
    found = [_item(name, 'query', f"up to {data.get('max_affected_rows') or 1} rows") for name, data in versions
             if data.get('agent_writes') == 'insert']
    if not found:
        return _check('agent_writes_approved', 'Agent writes are approved', 'medium', 'pass',
                      'Every write an AI agent may make over MCP needs a person\'s approval.')
    return _check('agent_writes_approved', 'Agent writes are approved', 'medium', 'fail',
                  _plural(len(found), 'saved query') + ' ' + _verb(len(found), 'lets', 'let')
                  + ' an AI agent insert rows without anyone approving.',
                  'Switch them to agent_writes: approval, unless the inserts are harmless.', found)


def _sql_columns(sql, dialect):
    """(table or None, column) for each column the SQL names - a table only when it says which. Empty when it can't be
    parsed. A SELECT * names none: what it reads isn't seen here."""
    try:
        import sqlglot
        from sqlglot import exp
        parsed = sqlglot.parse_one(sql, read=dialect if dialect in ('postgres', 'mysql', 'sqlite', 'duckdb',
                                                                     'clickhouse', 'trino') else None)
    except Exception:  # noqa: BLE001 - any SQL sqlglot can't read is one this check can't see into
        return set()
    aliases = {table.alias_or_name.lower(): table.name.lower() for table in parsed.find_all(exp.Table)}
    tables = set(aliases.values())
    found = set()
    for column in parsed.find_all(exp.Column):
        if not column.name:
            continue
        table = aliases.get(column.table.lower()) if column.table else (next(iter(tables)) if len(tables) == 1
                                                                        else None)
        found.add((table, column.name.lower()))
    return found


def _personal(table, column, described, said):
    """Whether a column looks like personal data: by its name (an `_id` is a reference to it, not the data, but for a
    national or tax id), or because a description says so - the connection's, or the query's own."""
    by_name = bool(_PII_NAME.search(column)) and (not column.endswith('_id')
                                                  or bool(re.search(r'(national|tax)_id$', column)))
    return by_name or (table, column) in described or column in said


def _masked(rules, table, column):
    rules = [r for r in rules or () if r.get('action') != 'keep']
    if table:
        return any(masking._matches(r['column'].lower(), None, table, column) for r in rules)
    return any(masking._column_part_matches(r['column'].lower(), column) for r in rules)


def _unmasked_pii(keys, roles, versions, connections):
    """PII-looking columns a saved query returns with no masking rule. Masked when the query's own rules match, or when
    every key and role in the workspace masks it - each caller then gets it masked either way."""
    callers = [entry.get('mask') or [] for grants in (keys, roles) for entry in grants.values()
               if entry.get('active') is not False]
    described = {}
    for name in connections:
        try:
            for row in descriptions.list_for(name):
                if row['table'] and row['column'] and _PII_TEXT.search(row['description'] or ''):
                    described[(row['table'].lower(), row['column'].lower())] = True
        except Exception:  # noqa: BLE001 - descriptions are a hint, never a reason the page fails
            continue
    found = []
    for name, data in versions:
        if data.get('query_type') == 'mongo' or not data.get('sql_query'):
            continue
        dialect = (connections.get(data.get('connection_name')) or {}).get('db')
        said = {column.lower() for column, text in (data.get('column_descriptions') or {}).items()
                if _PII_TEXT.search(text or '')}
        for table, column in sorted(_sql_columns(data['sql_query'], dialect), key=lambda c: (c[0] or '', c[1])):
            if not _personal(table, column, described, said):
                continue
            if _masked(data.get('mask'), table, column):
                continue
            if callers and all(_masked(rules, table, column) for rules in callers):
                continue
            found.append(_item(name, 'query', f'{table}.{column}' if table else column))
    if not found:
        return _check('pii_masked', 'Personal data is masked', 'high', 'pass',
                      'No saved query returns a column that looks like personal data without a masking rule.')
    return _check('pii_masked', 'Personal data is masked', 'high', 'fail',
                  f'{_plural(len(found), "column")} that {_verb(len(found), "looks", "look")} like personal data - a '
                  f'name, an email, an address - {_verb(len(found), "leaves", "leave")} saved queries unmasked.',
                  'Add a masking rule (hash, mask or drop) on the query, or on every key and role that calls it - '
                  'mask keeps a name\'s first letter, an email\'s domain.', found)


def _read_only_accounts(connections):
    return _check('read_only_accounts', 'Database accounts can only read', 'medium', 'manual',
                  'QueryAPIGate refuses writes it is not allowed, and narrows reads to allowed_tables, but it cannot '
                  'see what a database account may do - nor inside a function the database defines, which reads '
                  'whatever it was written to. The account is what ultimately bounds any query, so one with only the '
                  'rights its queries need is the last line of defence.',
                  'Give each connection an account with SELECT on the tables its queries need, and nothing more - '
                  'write access only where a key or agent writes. Then a table restriction can\'t be stepped around '
                  'by a stored function.',
                  [_item(name, 'connection', conn.get('db')) for name, conn in sorted(connections.items())
                   if conn.get('active', True)])


def _jwt_row_binding(roles):
    """F-04: when JWT sign-in is on, a role without require_claim_binding lets its users run a query that doesn't bind
    a parameter from their token (from_claim) - which returns every user's rows, not only theirs. Whether a role is
    customer-facing is the operator's call, so this is a manual check, not a fail."""
    if not config.jwt_enabled():
        return _check('jwt_row_binding', 'Signed-in users see only their own rows', 'high', 'pass',
                      'JWT sign-in is not enabled, so no role maps to externally signed-in users.', scope='server')
    unbound = [_item(name, 'role') for name, entry in sorted(roles.items())
               if entry.get('active') is not False and not entry.get('require_claim_binding')]
    if not unbound:
        return _check('jwt_row_binding', 'Signed-in users see only their own rows', 'high', 'pass',
                      'Every role binds its queries to the caller\'s token (require_claim_binding).', scope='server')
    return _check('jwt_row_binding', 'Signed-in users see only their own rows', 'high', 'manual',
                  f'{_plural(len(unbound), "role")} {_verb(len(unbound), "does", "do")} not set '
                  'require_claim_binding: a signed-in user who calls a query that takes no parameter from their '
                  'token (from_claim) gets every user\'s rows, not only their own.',
                  'For a role whose users are your customers, set require_claim_binding and give each of its queries '
                  'a from_claim parameter. Leave it off only for trusted, internal roles.', unbound, scope='server')


def _every_workspace():
    """Every workspace's keys, roles and live versions, for the checks of a server-wide setting: one workspace's view
    would say the setting is unused while another's callers rely on it (review of 2026-12-11). A name outside
    `default` says its workspace (team-b/films), as /metrics does."""
    keys, roles, versions = {}, {}, []
    for workspace in store.workspace_names():
        named = (lambda n: n) if workspace == DEFAULT_WORKSPACE else (lambda n, w=workspace: f'{w}/{n}')
        with in_workspace(workspace):
            keys.update({named(n): e for n, e in apikeys.list_keys().items()})
            roles.update({named(n): e for n, e in apikeys.list_roles().items()})
            versions += [(named(n), data) for n, _number, data, _collection in store.live_versions()]
    return keys, roles, versions


def assess(server_wide=True, now=None):
    """The checks for the workspace this request is in - and, for a server-wide role, the server's own - with the
    score and grade they come to."""
    now = now or datetime.now()
    keys = apikeys.list_keys()
    roles = apikeys.list_roles()
    active = {name: entry for name, entry in keys.items()
              if entry.get('active') is not False and not _expired(entry, now.date())}
    versions = [(name, data) for name, _number, data, _collection in store.live_versions()]
    connections = store.read_connections()
    checks = []
    if server_wide:
        every_key, every_role, every_version = _every_workspace()
        exposed = sorted(name for name, data in every_version if data.get('mcp', True))
        checks += [_open_server(), _shared_admin_key(), _server_rate_limit(), _stale_admins(now), _mcp_oauth(exposed),
                   _writes_unused(every_key, every_role, every_version), _jwt_row_binding(every_role)]
    checks += [_unmasked_pii(keys, roles, versions, connections), _plaintext_passwords(), _broad_writes(keys, roles),
               _every_connection(keys, roles), _unused_keys(active, now), _agent_inserts(versions),
               _keys_without_expiry(active), _expired_keys(keys, now.date()), _keys_without_ips(active),
               _read_only_accounts(connections)]
    score = max(0, 100 - sum(WEIGHTS[c['severity']] for c in checks if c['status'] == 'fail'))
    grade = next(letter for floor, letter in GRADES if score >= floor)
    order = {'fail': 0, 'manual': 1, 'pass': 2}
    checks.sort(key=lambda c: (order[c['status']], SEVERITIES.index(c['severity'])))
    counts = {status: sum(c['status'] == status for c in checks) for status in order}
    return {'score': score, 'grade': grade, 'counts': counts, 'checks': checks,
            'checked_at': now.strftime('%Y-%m-%d %H:%M:%S')}
