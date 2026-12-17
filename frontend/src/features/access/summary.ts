import { grantsPayload } from './grants';
import { rateLimitText } from './rateLimit';

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

type Payload = ReturnType<typeof grantsPayload>;

/** What it will be able to do, in a line or two per part - and what's worth a second look. */
export function summarize(payload: Payload) {
  const queries = typeof payload.queries === 'string' ? null : payload.queries;
  const connections = typeof payload.connections === 'string' ? null : payload.connections;
  const writable = (queries ?? []).filter((q) => typeof q === 'object').length;
  const lines: [string, string][] = [
    [
      'Connections',
      connections === null
        ? 'All - ad-hoc SQL on every one'
        : connections.length
          ? connections.join(', ')
          : 'None',
    ],
    [
      'Saved queries',
      queries === null
        ? 'All, read-only'
        : queries.length
          ? plural(queries.length, 'query', 'queries') + (writable ? ` (${writable} with writes)` : '')
          : connections === null || connections.length
            ? 'Only through its connections'
            : 'None',
    ],
    ['Collections', payload.collections.length ? payload.collections.join(', ') : 'None'],
    [
      'Writes',
      payload.allow_writes
        ? 'Allowed' + (payload.allowed_write_ops ? `: ${payload.allowed_write_ops.join(', ')}` : '')
        : writable
          ? 'Only through the queries marked write'
          : 'None',
    ],
    [
      'Tables',
      payload.allowed_tables
        ? payload.allowed_tables.join(', ') +
          (payload.refuse_unknown_functions ? ' (unknown functions refused)' : '')
        : 'Any',
    ],
    ['Masking', payload.mask ? plural(Object.keys(payload.mask).length, 'rule') : 'None of its own'],
    ['Rate limit', rateLimitText(payload)],
    [
      'Quota',
      payload.quota
        ? [
            payload.quota.calls ? plural(payload.quota.calls, 'call') : '',
            payload.quota.rows ? plural(payload.quota.rows, 'row') : '',
          ]
            .filter(Boolean)
            .join(' and ') + ` a ${payload.quota.per}`
        : 'None',
    ],
    ['From', payload.allowed_ips ? payload.allowed_ips.join(', ') : 'Any address'],
  ];
  const cautions: string[] = [];
  if (connections === null) cautions.push('It reaches every connection, and any added later.');
  if (payload.allow_writes && !payload.allowed_write_ops) cautions.push('It may write with any statement.');
  return { lines, cautions };
}
