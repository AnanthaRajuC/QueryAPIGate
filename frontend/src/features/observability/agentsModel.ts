import type { Schemas } from '@/api/client';

// The Agents screen's reading of the agent usage report (GET /api/v1/usage/agents): who an agent is - its own API key,
// a signed-in user, an administrator's token, or the shared admin key or no credential at all (both worth changing) -
// what each refusal code means and what to do about it, and an agent's runs bucketed across the window for its chart.

export type Agent = Schemas['AgentUsage'];
export type ApiKey = Schemas['ApiKey'];
export type Run = Schemas['HistoryEntry'];

export const WINDOWS = [
  { id: '1h', label: 'Last hour', short: '1 hour', hours: 1, buckets: 12 },
  { id: '24h', label: 'Last 24 hours', short: '24 hours', hours: 24, buckets: 24 },
  { id: '7d', label: 'Last 7 days', short: '7 days', hours: 24 * 7, buckets: 28 },
  { id: '30d', label: 'Last 30 days', short: '30 days', hours: 24 * 30, buckets: 30 },
] as const;
export type WindowId = (typeof WINDOWS)[number]['id'];

export const windowOf = (id: string | null) => WINDOWS.find((w) => w.id === id) ?? WINDOWS[1];

export type Identity = {
  kind: 'key' | 'user' | 'admin' | 'shared' | 'open' | 'unknown';
  /** What it is, in a few words: "API key", "Signed-in user". */
  label: string;
  /** Worth changing: an agent sharing a credential with full rights. */
  warn?: string;
  /** Where it is managed. */
  href?: string;
  /** Its state, for a key: "active, expires 2026-12-31", "inactive", "expired". */
  state?: string;
};

/** Who an agent is, from the name history records it by (usage.py: the key's name, jwt:<subject>, an administrator's
 * name, 'admin' for the shared key, '-' with no credential) and the keys and administrators this caller can read. */
export function identify(
  agent: string,
  keys: Record<string, ApiKey> | undefined,
  admins: string[] | undefined,
): Identity {
  const key = keys?.[agent];
  if (key) {
    const state = key.expired
      ? 'expired'
      : key.active === false
        ? 'inactive'
        : key.expires_at
          ? `active, expires ${key.expires_at.slice(0, 10)}`
          : 'active, never expires';
    return {
      kind: 'key',
      label: key.created_from_role ? `API key, from role ${key.created_from_role}` : 'API key',
      href: `/api-keys/${encodeURIComponent(agent)}`,
      state,
    };
  }
  if (agent.startsWith('jwt:')) return { kind: 'user', label: 'Signed-in user' };
  if (agent === 'admin')
    return {
      kind: 'shared',
      label: 'The shared admin key',
      warn: 'Every tool on every connection, with no limits, under a name it shares with every other use of that key. Give this agent its own key.',
    };
  if (agent === '-')
    return {
      kind: 'open',
      label: 'No credential',
      warn: 'Open access: the server has no key, administrator or sign-in set, so a local agent reaches everything. Set QUERYAPIGATE_API_KEY and give it a key.',
    };
  if (admins?.includes(agent))
    return {
      kind: 'admin',
      label: "An administrator's token",
      warn: 'An administrator’s rights, not an agent’s. Give the agent its own key, granted only what it needs.',
      href: '/administrators',
    };
  return { kind: 'unknown', label: keys ? 'A key since removed' : 'API key or administrator' };
}

/** What kind of failure a code is: the agent reached for more than it is granted, called it wrong, hit a limit, or the
 * database (or the server) failed. */
export type RefusalKind = 'grant' | 'call' | 'limit' | 'failed';

export const KIND_LABELS: Record<RefusalKind, string> = {
  grant: 'Refused by its grant',
  call: 'Called wrong',
  limit: 'Stopped by a limit',
  failed: 'Failed',
};

const REFUSALS: Record<string, { kind: RefusalKind; means: string; todo: string }> = {
  table_not_allowed: {
    kind: 'grant',
    means: 'It asked for a table outside its allowed tables.',
    todo: 'Widen allowed_tables if it should read it; else the grant did its job.',
  },
  mask_unresolvable: {
    kind: 'grant',
    means: 'Its masking rules couldn’t follow a result column back to its source, so the result was refused.',
    todo: 'Name the columns plainly in the SQL, or give it a saved query that does.',
  },
  read_only: {
    kind: 'grant',
    means: 'It tried to write through execute_sql, which is read-only over MCP.',
    todo: 'If it should write, give it a saved query marked for agents to write, approved per call.',
  },
  connection_forbidden: {
    kind: 'grant',
    means: 'It used a connection its grant doesn’t include.',
    todo: 'Grant the connection if it should use it.',
  },
  write_op_not_allowed: {
    kind: 'grant',
    means: 'A write its allowed write operations don’t include.',
    todo: 'Change allowed_write_ops if it should.',
  },
  path_not_allowed: {
    kind: 'grant',
    means: 'It asked a DuckDB connection for a file outside its allowed paths.',
    todo: 'Add the path to the connection’s allowed_paths if it should read it.',
  },
  table_check_failed: {
    kind: 'grant',
    means: 'Its SQL couldn’t be analysed to enforce allowed tables, so it was refused.',
    todo: 'Simpler SQL, or a saved query.',
  },
  admin_only: {
    kind: 'grant',
    means: 'Something only an administrator may do - another database on the server.',
    todo: 'Leave out `database`, or give it a saved query.',
  },
  sign_in_required: {
    kind: 'grant',
    means: 'The query takes values from a sign-in token, and the agent called it with a key.',
    todo: 'Let the agent sign in (OAuth), or use another query.',
  },
  claim_missing: {
    kind: 'grant',
    means: 'Its sign-in token lacks a claim the query needs.',
    todo: 'Have the identity provider issue the claim.',
  },
  query_not_found: {
    kind: 'call',
    means: 'It called a tool that doesn’t exist, or one it may not run.',
    todo: 'Check what Tools lists for its key - it may hold an old list.',
  },
  mcp_disabled: {
    kind: 'call',
    means: 'It called a saved query taken off MCP.',
    todo: 'Turn its MCP exposure back on, or the agent has an old tool list.',
  },
  param_required: {
    kind: 'call',
    means: 'It left out a required argument.',
    todo: 'Describe the parameter better: agents read the description.',
  },
  param_invalid: {
    kind: 'call',
    means: 'An argument broke its rules - type, range or pattern.',
    todo: 'Describe the parameter, and its format, in the query.',
  },
  multiple_statements: {
    kind: 'call',
    means: 'It sent more than one SQL statement in one call.',
    todo: 'Nothing to change: one statement a call.',
  },
  table_not_found: {
    kind: 'call',
    means: 'It named a table that isn’t there.',
    todo: 'Descriptions on tables and columns help it find the right one.',
  },
  rate_limited: {
    kind: 'limit',
    means: 'Its key’s rate limit, or the server’s, refused it.',
    todo: 'Raise the key’s rate_limit if this is its normal pace.',
  },
  query_rate_limited: {
    kind: 'limit',
    means: 'The saved query’s own rate limit refused it.',
    todo: 'Raise the query’s limit, or cache its result.',
  },
  quota_exceeded: {
    kind: 'limit',
    means: 'Its quota of calls or rows for the period is used up.',
    todo: 'Raise the quota, or wait for the period to reset.',
  },
  query_timeout: {
    kind: 'limit',
    means: 'The query ran past its timeout.',
    todo: 'Make it cheaper - an index, a narrower query - or raise query_timeout.',
  },
  too_many_concurrent: {
    kind: 'limit',
    means: 'More calls at once than its max_concurrent allows.',
    todo: 'Raise max_concurrent if it runs calls in parallel on purpose.',
  },
  upstream_failed: {
    kind: 'failed',
    means: 'The database refused or failed the query.',
    todo: 'The run’s error says why - often the SQL itself.',
  },
  internal_error: {
    kind: 'failed',
    means: 'Something failed in the server.',
    todo: 'The server’s log has the request id.',
  },
  unavailable: {
    kind: 'failed',
    means: 'The database or a service it needs couldn’t be reached.',
    todo: 'Connections shows whether it is up.',
  },
};

export function refusal(code: string): { kind: RefusalKind; means: string; todo: string } {
  return (
    REFUSALS[code] ?? {
      kind: code.endsWith('_not_allowed') || code === 'forbidden' ? 'grant' : 'failed',
      means: 'See the error codes in the API reference.',
      todo: 'The run’s error message says more.',
    }
  );
}

/** Failures by kind, for a row's split bar. */
export function byKind(refusals: Agent['refusals']): Record<RefusalKind, number> {
  const out: Record<RefusalKind, number> = { grant: 0, call: 0, limit: 0, failed: 0 };
  for (const [code, n] of Object.entries(refusals)) out[refusal(code).kind] += n;
  return out;
}

/** An agent's runs across [since, until) in `buckets` equal steps: calls and failures in each. */
export function buckets(
  runs: Run[],
  since: string,
  until: string,
  count: number,
): { start: number; calls: number; failed: number }[] {
  const from = Date.parse(since);
  const to = Date.parse(until);
  const step = (to - from) / count;
  const out = Array.from({ length: count }, (_, i) => ({ start: from + i * step, calls: 0, failed: 0 }));
  if (!(step > 0)) return out;
  for (const run of runs) {
    const at = Date.parse(run.executed_at.replace(' ', 'T'));
    const i = Math.floor((at - from) / step);
    const bucket = out[i];
    if (!bucket) continue;
    bucket.calls += 1;
    if (run.status === 'error') bucket.failed += 1;
  }
  return out;
}

/** What a run called, in a few words: the saved query, or the start of its SQL. */
export function called(run: Run): string {
  if (run.query) return run.query;
  if (run.sql) return run.sql.length > 80 ? run.sql.slice(0, 80) + '…' : run.sql;
  return run.sql_sha256 ? `ad-hoc SQL (sha256 ${run.sql_sha256.slice(0, 12)}…)` : 'ad-hoc SQL';
}
