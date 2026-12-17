import { useState, type ReactNode } from 'react';

import { useAllQueries, useCollections, useConnections, type RoleEntry } from '@/app/data';
import { Field } from '@/app/feedback';
import { MaskRulesField } from './MaskRules';
import { maskPayload, type MaskRule } from './maskRules';

// What a key and a role share (ui.py scopeNode, queryGrantTags, collectionGrantField and the grant fields of
// openApiKeyForm / openRoleForm): their tags in a table row, and the form fields that edit them.

type CollectionCounts = Record<string, { queries: string[] }> | undefined;

/** Query names plus collection grants, as tags - one renderer for both tables (ui.py queryGrantTags). */
export function queryGrantTags(entry: RoleEntry, collections: CollectionCounts): ReactNode[] {
  const tags: ReactNode[] = [];
  if (entry.queries === '*') {
    tags.push(
      <span key="all-queries" className="tag">
        all queries
      </span>,
    );
  } else {
    (entry.queries ?? []).forEach((q) => {
      const writable = typeof q === 'object' && q.allow_writes;
      const name = typeof q === 'object' ? q.name : q;
      tags.push(
        <span key={'q:' + name} className="tag" title={writable ? name + ' — write access' : undefined}>
          {name + (writable ? ' (write)' : '')}
        </span>,
      );
    });
  }
  (entry.collections ?? []).forEach((c) => {
    const n = collections?.[c]?.queries.length ?? 0;
    tags.push(
      <span
        key={'c:' + c}
        className="tag coll"
        title={`Every query in collection ${c} (${n} now, including any added later) — read-only`}
      >
        {c + '/'}
      </span>,
    );
  });
  return tags;
}

/** A key's "Scope" cell: its connections, then its query and collection grants (ui.py scopeNode). */
export function ScopeNode({ entry, collections }: { entry: RoleEntry; collections: CollectionCounts }) {
  const tags: ReactNode[] = [];
  if (entry.connections === '*') {
    tags.push(
      <span key="all-connections" className="tag coll">
        all connections
      </span>,
    );
  } else {
    (entry.connections ?? []).forEach((c) =>
      tags.push(
        <span key={'conn:' + c} className="tag coll">
          {'conn: ' + c}
        </span>,
      ),
    );
  }
  tags.push(...queryGrantTags(entry, collections));
  return tags.length ? <div className="tags scope">{tags}</div> : <span className="dim">—</span>;
}

export function ExampleBadge() {
  return (
    <span className="tag example" title="Installed by the example APIs — removing the examples removes it">
      example
    </span>
  );
}

// ---- the form ----

export interface GrantState {
  allConnections: boolean;
  connections: string[];
  allQueries: boolean;
  /** query name -> write through it */
  queries: Record<string, boolean>;
  collections: string[];
  allowWrites: boolean;
  writeOps: string;
  tables: string;
  /** With tables set, refuse SQL calling a function we don't recognise as a built-in (e.g. a database UDF) */
  refuseUnknownFunctions: boolean;
  rateLimit: string;
  /** How many of the rate limit's calls may come at once - '' for the whole count */
  rateBurst: string;
  ips: string;
  mask: MaskRule[];
  /** ADR 0011: the caller's own limits, narrowing the server's - '' for none */
  maxConcurrent: string;
  queryTimeout: string;
  maxRows: string;
  quotaCalls: string;
  quotaRows: string;
  quotaPer: 'day' | 'month';
}

export function initialGrants(existing?: RoleEntry): GrantState {
  const queries: Record<string, boolean> = {};
  if (existing && existing.queries !== '*') {
    existing.queries.forEach((q) => {
      if (typeof q === 'object') queries[q.name] = Boolean(q.allow_writes);
      else queries[q] = false;
    });
  }
  return {
    allConnections: !existing || existing.connections === '*',
    connections: existing && existing.connections !== '*' ? existing.connections : [],
    allQueries: existing?.queries === '*',
    queries,
    collections: existing?.collections ?? [],
    allowWrites: Boolean(existing?.allow_writes),
    writeOps: (existing?.allowed_write_ops ?? []).join(', '),
    tables: (existing?.allowed_tables ?? []).join(', '),
    refuseUnknownFunctions: Boolean(existing?.refuse_unknown_functions),
    rateLimit: existing?.rate_limit ?? '',
    rateBurst: existing?.rate_limit_burst?.toString() ?? '',
    ips: (existing?.allowed_ips ?? []).join(', '),
    mask: (existing?.mask ?? []).map((r) => ({ column: r.column, action: r.action })),
    maxConcurrent: existing?.max_concurrent?.toString() ?? '',
    queryTimeout: existing?.query_timeout?.toString() ?? '',
    maxRows: existing?.max_rows?.toString() ?? '',
    quotaCalls: existing?.quota?.calls?.toString() ?? '',
    quotaRows: existing?.quota?.rows?.toString() ?? '',
    quotaPer: existing?.quota?.per ?? 'month',
  };
}

/** A number field's value: null when blank (no limit of its own). */
const num = (text: string) => (text.trim() ? Number(text) : null);

const list = (text: string, lower = false) => {
  const items = text
    .split(',')
    .map((v) => (lower ? v.trim().toLowerCase() : v.trim()))
    .filter(Boolean);
  return items.length ? items : null;
};

/** The request fields for these grants - only what exists now can be granted (as in /ui). */
export function grantsPayload(state: GrantState, connectionNames: string[], queryNames: string[]) {
  return {
    connections: state.allConnections ? '*' : connectionNames.filter((c) => state.connections.includes(c)),
    allow_writes: state.allowWrites,
    queries: state.allQueries
      ? '*'
      : queryNames
          .filter((q) => q in state.queries)
          .map((q) => (state.queries[q] ? { name: q, allow_writes: true } : q)),
    collections: state.collections,
    rate_limit: state.rateLimit.trim() || null,
    // a burst shapes a rate limit: none without one
    rate_limit_burst: state.rateLimit.trim() ? num(state.rateBurst) : null,
    allowed_ips: list(state.ips),
    allowed_write_ops: list(state.writeOps, true),
    allowed_tables: list(state.tables, true),
    refuse_unknown_functions: state.refuseUnknownFunctions,
    mask: maskPayload(state.mask, null),
    max_concurrent: num(state.maxConcurrent),
    query_timeout: num(state.queryTimeout),
    max_rows: num(state.maxRows),
    quota:
      state.quotaCalls.trim() || state.quotaRows.trim()
        ? {
            ...(state.quotaCalls.trim() ? { calls: Number(state.quotaCalls) } : {}),
            ...(state.quotaRows.trim() ? { rows: Number(state.quotaRows) } : {}),
            per: state.quotaPer,
          }
        : null,
  };
}

const TABLES_HINT =
  'Optional, comma-separated table names — e.g. "orders, customers, billing.invoices". Restricts every statement (read or write) to only these tables, on mysql/postgres/clickhouse/sqlite/duckdb/trino connections. A bare name is the table in the connection\'s own database or schema (public on PostgreSQL); write schema.table for one elsewhere. A query against an unsupported connection type (h2, jdbc) is always rejected while this is set, not silently unrestricted; on mongo these are collections. Leave blank to allow any table.';

const BURST_HINT =
  "Optional — how many of the rate limit's calls may come at once. The limit still refills at its own pace: 1000/hour with a burst of 20 allows 20 calls at once, then one every 3.6 seconds. Blank: the whole limit at once.";

const HINTS = {
  k: {
    queries:
      '— independent of connections above: runnable by name even without connection access, for an external client that should only see its own approved queries. Check "write" on a query to let this key write through it specifically, even with no blanket write access — "All saved queries" above can never carry write access, only a specific enumerated list can.',
    queryWrite: (q: string) => `Allow this key to write through ${q} specifically`,
    writeOps:
      'Optional, comma-separated SQL keywords — e.g. "insert, update". Only takes effect when Allow writes is on; narrows which write statements this key may perform. Leave blank to allow any write.',
    rateLimit:
      'Optional, this key only — e.g. "100/minute". Checked in addition to QUERYAPIGATE_RATE_LIMIT, not instead of it. Leave blank for no limit of its own.',
    ips: 'Optional, comma-separated IP addresses or CIDR ranges — e.g. "203.0.113.5, 10.0.0.0/8". Leave blank to allow any address.',
  },
  r: {
    queries: null,
    queryWrite: (q: string) => `Allow a key created from this role to write through ${q} specifically`,
    writeOps:
      'Optional, comma-separated SQL keywords — e.g. "insert, update". Only takes effect when Allow writes is on.',
    rateLimit: 'Optional — e.g. "100/minute". Leave blank for no limit of its own.',
    ips: 'Optional, comma-separated IP addresses or CIDR ranges. Leave blank to allow any address.',
  },
};

/** The names a grant form offers: existing connections, saved queries and collections. */
export function useGrantChoices() {
  const connections = useConnections();
  const queries = useAllQueries();
  const collections = useCollections();
  return {
    connectionNames: (connections.data ?? []).map((c) => c.name).sort(),
    queryNames: (queries.data ?? []).map((q) => q.name).sort(),
    collections: collections.data?.collections,
  };
}

const dimmed = (off: boolean) => (off ? { opacity: 0.4, pointerEvents: 'none' as const } : { opacity: 1 });

/** What a grant form's sections share: which form (prefix "k" for a key, "r" for a role), its state, and its setter. */
interface SectionProps {
  prefix: 'k' | 'r';
  state: GrantState;
  onChange: (next: GrantState) => void;
}

/** How many saved queries before their list gets a filter. */
const FILTER_FROM = 9;

/** What it can reach: connections, saved queries (each with its own write access) and collections. */
export function ReachFields({ prefix, state, onChange }: SectionProps) {
  const { connectionNames, queryNames, collections } = useGrantChoices();
  const hints = HINTS[prefix];
  const [filter, setFilter] = useState('');
  const set = (patch: Partial<GrantState>) => onChange({ ...state, ...patch });
  const toggle = (items: string[], item: string, on: boolean) =>
    on ? [...items, item] : items.filter((i) => i !== item);
  const collectionNames = Object.keys(collections ?? {}).sort();
  const many = queryNames.length >= FILTER_FROM;
  const needle = filter.trim().toLowerCase();
  // a checked query stays in view whatever the filter: what's granted is never hidden
  const shownQueries = needle
    ? queryNames.filter((q) => q.toLowerCase().includes(needle) || q in state.queries)
    : queryNames;
  return (
    <>
      <label className="switch">
        <input
          id={`${prefix}-all`}
          type="checkbox"
          checked={state.allConnections}
          onChange={(e) => set({ allConnections: e.target.checked })}
        />
        All connections
      </label>
      <div className="field">
        <label>Allowed connections</label>
        <div className="tags" style={dimmed(state.allConnections)}>
          {connectionNames.length ? (
            connectionNames.map((c) => (
              <label key={c} className="switch" style={{ fontWeight: 400 }}>
                <input
                  type="checkbox"
                  checked={!state.allConnections && state.connections.includes(c)}
                  onChange={(e) => set({ connections: toggle(state.connections, c, e.target.checked) })}
                />
                {c}
              </label>
            ))
          ) : (
            <span className="hint">No connections exist yet — add one on the Connections tab first.</span>
          )}
        </div>
      </div>
      <label className="switch">
        <input
          id={`${prefix}-all-queries`}
          type="checkbox"
          checked={state.allQueries}
          onChange={(e) => set({ allQueries: e.target.checked })}
        />
        All saved queries
      </label>
      <div className="field">
        <label htmlFor={many ? `${prefix}-query-filter` : undefined}>Additional saved-query access</label>
        {many ? (
          <input
            id={`${prefix}-query-filter`}
            type="search"
            className="grant-filter"
            value={filter}
            placeholder={`Filter ${queryNames.length} saved queries…`}
            autoComplete="off"
            spellCheck={false}
            disabled={state.allQueries}
            onChange={(e) => setFilter(e.target.value)}
          />
        ) : null}
        <div className="tags" style={dimmed(state.allQueries)}>
          {queryNames.length ? (
            shownQueries.map((q) => {
              const checked = !state.allQueries && q in state.queries;
              return (
                <label key={q} className="switch" style={{ fontWeight: 400 }}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => {
                      const next = { ...state.queries };
                      if (e.target.checked) next[q] = false;
                      else delete next[q];
                      set({ queries: next });
                    }}
                  />
                  {q}
                  <span className="switch" style={{ fontWeight: 400, marginLeft: 6 }}>
                    <input
                      type="checkbox"
                      title={hints.queryWrite(q)}
                      disabled={!checked}
                      checked={checked && Boolean(state.queries[q])}
                      onChange={(e) => set({ queries: { ...state.queries, [q]: e.target.checked } })}
                    />
                    write
                  </span>
                </label>
              );
            })
          ) : (
            <span className="hint">
              No saved queries exist yet — add one on the API Repository tab first.
            </span>
          )}
        </div>
        {hints.queries ? <span className="hint">{hints.queries}</span> : null}
      </div>
      <div className="field">
        <label>Collections</label>
        <div className="tags">
          {collectionNames.length ? (
            collectionNames.map((c) => (
              <label key={c} className="switch" style={{ fontWeight: 400 }}>
                <input
                  type="checkbox"
                  checked={state.collections.includes(c)}
                  onChange={(e) => set({ collections: toggle(state.collections, c, e.target.checked) })}
                />
                {c}
                <span className="dim">{` (${collections![c]!.queries.length})`}</span>
              </label>
            ))
          ) : (
            <span className="hint">No collections yet — file a saved query under one first.</span>
          )}
        </div>
        <span className="hint">
          — reaches every query in the collection, including ones filed there later; read-only, and never
          ad-hoc SQL. Moving a query into or out of a collection changes what this key can run.
        </span>
      </div>
    </>
  );
}

/** Writes, and the tables every statement is held to. */
export function WriteFields({ prefix, state, onChange }: SectionProps) {
  const hints = HINTS[prefix];
  const set = (patch: Partial<GrantState>) => onChange({ ...state, ...patch });
  return (
    <>
      <label className="switch">
        <input
          id={`${prefix}-writes`}
          type="checkbox"
          checked={state.allowWrites}
          onChange={(e) => set({ allowWrites: e.target.checked })}
        />
        Allow writes<span className="hint">— still capped by QUERYAPIGATE_ALLOW_WRITES</span>
      </label>
      <Field id={`${prefix}-allowed-write-ops`} label="Allowed write operations" hint={hints.writeOps}>
        <input
          id={`${prefix}-allowed-write-ops`}
          value={state.writeOps}
          placeholder="e.g. insert, update"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => set({ writeOps: e.target.value })}
        />
      </Field>
      <Field id={`${prefix}-allowed-tables`} label="Allowed tables" hint={TABLES_HINT}>
        <input
          id={`${prefix}-allowed-tables`}
          value={state.tables}
          placeholder="e.g. orders, customers"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => set({ tables: e.target.value })}
        />
      </Field>
      <label className="switch" style={dimmed(!state.tables.trim())}>
        <input
          id={`${prefix}-refuse-unknown-functions`}
          type="checkbox"
          checked={state.refuseUnknownFunctions}
          disabled={!state.tables.trim()}
          onChange={(e) => set({ refuseUnknownFunctions: e.target.checked })}
        />
        Refuse unknown functions
        <span className="hint">
          — refuse any statement calling a function we don't recognise as a built-in (e.g. a database-defined
          UDF), since what it reads can't be checked against the allowed tables. Needs allowed tables.
        </span>
      </label>
    </>
  );
}

/** Its column masking. */
export function MaskFields({ prefix, state, onChange }: SectionProps) {
  const set = (patch: Partial<GrantState>) => onChange({ ...state, ...patch });
  return (
    <MaskRulesField
      id={`${prefix}-mask`}
      rules={state.mask}
      onChange={(mask) => set({ mask })}
      who={prefix === 'k' ? 'this key' : 'a key created from this role'}
    />
  );
}

/** Its rate limit and burst. */
export function RateFields({ prefix, state, onChange }: SectionProps) {
  const hints = HINTS[prefix];
  const set = (patch: Partial<GrantState>) => onChange({ ...state, ...patch });
  return (
    <div className="grant-limits">
      <Field id={`${prefix}-rate-limit`} label="Rate limit" hint={hints.rateLimit}>
        <input
          id={`${prefix}-rate-limit`}
          value={state.rateLimit}
          placeholder="e.g. 100/minute"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => set({ rateLimit: e.target.value })}
        />
      </Field>
      <Field id={`${prefix}-rate-burst`} label="Burst" hint={BURST_HINT}>
        <input
          id={`${prefix}-rate-burst`}
          type="number"
          min={1}
          step={1}
          value={state.rateBurst}
          disabled={!state.rateLimit.trim()}
          placeholder={state.rateLimit.trim() ? 'whole limit' : 'needs a rate limit'}
          onChange={(e) => set({ rateBurst: e.target.value })}
        />
      </Field>
    </div>
  );
}

/** The addresses it may call from. */
export function NetworkFields({ prefix, state, onChange }: SectionProps) {
  const hints = HINTS[prefix];
  const set = (patch: Partial<GrantState>) => onChange({ ...state, ...patch });
  return (
    <Field id={`${prefix}-allowed-ips`} label="Allowed IPs" hint={hints.ips}>
      <input
        id={`${prefix}-allowed-ips`}
        value={state.ips}
        placeholder="e.g. 203.0.113.5, 10.0.0.0/8"
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => set({ ips: e.target.value })}
      />
    </Field>
  );
}

/** Its own limits per call (queries at once, time, rows) and its usage quota (ADR 0011). */
export function CallerLimitFields({ prefix, state, onChange }: SectionProps) {
  const set = (patch: Partial<GrantState>) => onChange({ ...state, ...patch });
  return (
    <>
      <div className="grant-limits">
        <Field
          id={`${prefix}-max-concurrent`}
          label="Queries at once"
          hint="Running at the same time, across instances. Blank: no limit of its own."
        >
          <input
            id={`${prefix}-max-concurrent`}
            type="number"
            min={1}
            max={1000}
            step={1}
            value={state.maxConcurrent}
            onChange={(e) => set({ maxConcurrent: e.target.value })}
          />
        </Field>
        <Field
          id={`${prefix}-query-timeout`}
          label="Time limit (s)"
          hint="Per query. The server's own limit still applies if lower."
        >
          <input
            id={`${prefix}-query-timeout`}
            type="number"
            min={0.1}
            step="any"
            value={state.queryTimeout}
            onChange={(e) => set({ queryTimeout: e.target.value })}
          />
        </Field>
        <Field id={`${prefix}-max-rows`} label="Rows per call" hint="A page, a stream or an MCP result.">
          <input
            id={`${prefix}-max-rows`}
            type="number"
            min={1}
            step={1}
            value={state.maxRows}
            onChange={(e) => set({ maxRows: e.target.value })}
          />
        </Field>
      </div>
      <div className="grant-limits">
        <Field
          id={`${prefix}-quota-calls`}
          label="Quota: calls"
          hint={
            prefix === 'k'
              ? 'Successful data calls per period - then 429 until it resets.'
              : 'Each signed-in user gets this allowance of their own.'
          }
        >
          <input
            id={`${prefix}-quota-calls`}
            type="number"
            min={1}
            step={1}
            value={state.quotaCalls}
            onChange={(e) => set({ quotaCalls: e.target.value })}
          />
        </Field>
        <Field id={`${prefix}-quota-rows`} label="Quota: rows" hint="Rows those calls return.">
          <input
            id={`${prefix}-quota-rows`}
            type="number"
            min={1}
            step={1}
            value={state.quotaRows}
            onChange={(e) => set({ quotaRows: e.target.value })}
          />
        </Field>
        <Field id={`${prefix}-quota-per`} label="Per" hint="Calendar periods, server time.">
          <select
            id={`${prefix}-quota-per`}
            value={state.quotaPer}
            onChange={(e) => set({ quotaPer: e.target.value as 'day' | 'month' })}
          >
            <option value="month">month</option>
            <option value="day">day</option>
          </select>
        </Field>
      </div>
    </>
  );
}

/** The grant fields of the key form (prefix "k") and the role form (prefix "r"), in the classic order - every section
 * above, one after another, as a drawer shows them. The New API key page lays them out section by section. */
export function GrantFields(props: SectionProps) {
  return (
    <>
      <ReachFields {...props} />
      <WriteFields {...props} />
      <MaskFields {...props} />
      <RateFields {...props} />
      <NetworkFields {...props} />
      <CallerLimitFields {...props} />
    </>
  );
}
