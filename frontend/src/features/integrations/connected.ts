import { useQueries, useQuery } from '@tanstack/react-query';

import { api, unwrap, unwrapWithEtag, type Schemas } from '@/api/client';
import { useAllQueries, useCan, useConnections, useSettings } from '@/app/data';
import { useCdcSources } from '@/features/cdcsources/shared';
import { useDestinations, useExports } from '@/features/exports/shared';
import { useWebhooks } from '@/features/webhooks/shared';

import { ALL_ITEMS, settingsOf, type Integration } from './catalog';

// What is connected now, as the Integrations screen shows it: each connection, destination, webhook, CDC source, agent
// and setting that's set, under the entry it belongs to - from the lists the Console's other screens read.

type Connection = Schemas['Connection'];
export type SettingRow = Schemas['SettingsSection']['rows'][number];
export type Instance = Schemas['Instance'];

export interface Connected {
  key: string;
  /** The catalog entry it is one of. */
  item: Integration;
  name: string;
  /** Where it is: a host and database, a URL, a setting's value. */
  where: string;
  state: 'ok' | 'off' | 'bad';
  stateText: string;
  /** What uses it, or how much it has done. */
  activity: string;
  detail:
    | { kind: 'connection'; connection: Connection; queries: string[] }
    | { kind: 'destination'; destination: Schemas['Destination']; exports: string[] }
    | { kind: 'webhook'; webhook: Schemas['Webhook'] }
    | { kind: 'cdc'; source: Schemas['CdcSource'] }
    | { kind: 'agent'; agent: Schemas['AgentUsage'] }
    | { kind: 'setting'; rows: SettingRow[]; instances?: Instance[] };
}

/** Days an agent counts as connected for, after its last call. */
export const AGENT_DAYS = 30;

const ENTRY_OF: Record<string, string> = {
  postgres: 'postgresql',
  mysql: 'mysql',
  mongo: 'mongodb',
  clickhouse: 'clickhouse',
  sqlite: 'sqlite',
  duckdb: 'duckdb',
  trino: 'trino',
  h2: 'h2',
  jdbc: 'jdbc',
};

/** The catalog entry a connection type is (its name and mark): postgres is PostgreSQL. */
export const entryOfDb = (db: string): Integration | undefined =>
  ENTRY_OF[db] ? ALL_ITEMS.find((i) => i.id === ENTRY_OF[db]) : undefined;

export const isFiles = (c: Connection) => c.db === 'duckdb' && c.database === ':memory:';

/** The entry a files connection is: the object storage its paths name, or this server's own files. */
export function filesEntry(paths: string[]) {
  if (paths.some((p) => p.startsWith('s3://'))) return 's3';
  if (paths.some((p) => /^gc?s:\/\//.test(p))) return 'gcs';
  if (paths.some((p) => p.startsWith('r2://'))) return 'r2';
  return 'local-files';
}

const entry = (id: string) => ALL_ITEMS.find((i) => i.id === id)!;

/** How Settings' Cache backend row ends when the server couldn't reach the Redis-compatible server (config.py). */
const UNREACHABLE = ' - not reachable now';

/** Which Redis-compatible entry a Cache backend value names ("Valkey 8.1.12 (redis://...)"): Redis when none does. */
const cacheEntry = (value: string | null) =>
  ALL_ITEMS.find((i) => i.server && value?.startsWith(`${i.server} `))?.id ?? 'redis';
export const plural = (n: number, one: string, many = one + 's') =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** A saved connection in full, as the connection form reads it - the same cache entry. */
const detailQuery = (name: string) => ({
  queryKey: ['connections', 'detail', name],
  queryFn: async () =>
    unwrapWithEtag(await api.GET('/api/v1/connections/{name}', { params: { path: { name } } })),
  retry: false,
});
export const useConnectionDetail = (name: string) => useQuery(detailQuery(name));

function whereIs(c: Connection) {
  const host = c.host ? c.host + (c.port ? `:${c.port}` : '') : '';
  return [host, c.database].filter(Boolean).join(' / ');
}

/** Everything connected, in the catalog's order. `pending` until the connections have loaded. */
export function useConnected(): { list: Connected[]; pending: boolean } {
  const can = useCan();
  const connections = useConnections();
  const queries = useAllQueries();
  const destinations = useDestinations();
  const exports = useExports();
  const webhooks = useWebhooks();
  const sources = useCdcSources();
  const settings = useSettings();
  // every running instance's cache server (GET /api/v1/instances, schema 25): one per instance, not just this one's
  const instances = useQuery({
    queryKey: ['instances'],
    queryFn: async () => unwrap(await api.GET('/api/v1/instances')).items,
    retry: false,
    refetchInterval: 30_000,
  });
  const agents = useQuery({
    queryKey: ['usage', 'agents', `${AGENT_DAYS}d`],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/usage/agents', { params: { query: { hours: AGENT_DAYS * 24 } } })),
    enabled: can('observe'),
    retry: false,
  });
  // where these are is in their options, which the list leaves out
  const inOptions = (connections.data ?? []).filter((c) => isFiles(c) || c.db === 'jdbc');
  const details = useQueries({ queries: inOptions.map((c) => detailQuery(c.name)) });
  const optionsOf = (name: string) =>
    details[inOptions.findIndex((c) => c.name === name)]?.data?.data.options ?? {};
  const pathsOf = (name: string) => (optionsOf(name).allowed_paths as string[] | undefined) ?? [];
  const where = (c: Connection) =>
    isFiles(c)
      ? pathsOf(c.name).join(', ') || 'No files allowed yet'
      : c.db === 'jdbc'
        ? String(optionsOf(c.name).jdbc_url ?? '')
        : whereIs(c);

  const list: Connected[] = [];
  for (const c of connections.data ?? []) {
    const id = isFiles(c) ? filesEntry(pathsOf(c.name)) : ENTRY_OF[c.db];
    if (!id) continue;
    const used = (queries.data ?? []).filter((q) => q.connection_name === c.name).map((q) => q.name);
    list.push({
      key: `connection:${c.name}`,
      item: entry(id),
      name: c.name,
      where: where(c),
      state: c.active ? 'ok' : 'off',
      stateText: c.active ? 'Active' : 'Inactive',
      activity: used.length ? plural(used.length, 'saved query', 'saved queries') : '',
      detail: { kind: 'connection', connection: c, queries: used },
    });
  }
  for (const a of agents.data?.items ?? [])
    list.push({
      key: `agent:${a.agent}`,
      item: entry('mcp'),
      name: a.agent,
      where: a.connections.join(', '),
      state: 'ok',
      stateText: 'Called',
      activity: plural(a.calls, 'call'),
      detail: { kind: 'agent', agent: a },
    });
  for (const w of webhooks.data ?? [])
    list.push({
      key: `webhook:${w.name}`,
      item: entry('webhooks'),
      name: w.name,
      where: w.url,
      state: !w.active ? 'off' : w.delivery.failing ? 'bad' : 'ok',
      stateText: !w.active ? 'Paused' : w.delivery.failing ? 'Failing' : 'Active',
      activity: `${(w.delivery.delivered ?? 0).toLocaleString()} delivered`,
      detail: { kind: 'webhook', webhook: w },
    });
  for (const d of destinations.data ?? []) {
    const used = (exports.data ?? []).filter((e) => e.destination === d.name).map((e) => e.name);
    list.push({
      key: `destination:${d.name}`,
      item: entry('exports'),
      name: d.name,
      where: d.url,
      state: 'ok',
      stateText: 'Saved',
      activity: used.length ? plural(used.length, 'export') : '',
      detail: { kind: 'destination', destination: d, exports: used },
    });
  }
  for (const s of sources.data ?? [])
    list.push({
      key: `cdc:${s.name}`,
      item: entry('debezium'),
      name: s.name,
      where: s.connection,
      state: s.last_received_at ? 'ok' : 'off',
      stateText: s.last_received_at ? 'Receiving' : 'Never reached',
      activity: '',
      detail: { kind: 'cdc', source: s },
    });
  const rows = settings.data?.flatMap((s) => s.rows) ?? [];
  // the cache servers the running instances use, by URL - each in its card; else, this instance's alone (Settings)
  const caches = new Map<string, Instance[]>();
  for (const i of instances.data ?? [])
    if (i.cache) caches.set(i.cache.url, [...(caches.get(i.cache.url) ?? []), i]);
  const cacheEnv = 'QUERYAPIGATE_REDIS_URL';
  const ownCache = rows.find((r) => r.env === cacheEnv && r.source !== 'default');
  for (const [url, used] of caches) {
    const server = used.find((i) => i.cache!.server)?.cache!.server ?? null;
    const here = used.some((i) => i.this);
    // what this instance's Settings say now beats what the server said when the instance started
    const down = here ? !!ownCache?.value.endsWith(UNREACHABLE) : !server;
    list.push({
      key: `cache:${url}`,
      item: entry(cacheEntry(server && `${server} `)),
      name: server ?? 'Not identified',
      where: url,
      state: down ? 'bad' : 'ok',
      stateText: down ? (here ? 'Not reachable' : 'Didn’t answer at start') : 'Set',
      activity: plural(used.length, 'instance') + (here ? ', this one' : ''),
      detail: { kind: 'setting', rows: here ? rows.filter((r) => r.env === cacheEnv) : [], instances: used },
    });
  }
  for (const item of ALL_ITEMS) {
    if (item.server && caches.size) continue; // listed above, from every instance
    const key = rows.find((r) => settingsOf(item).includes(r.env) && r.source !== 'default');
    if (!key) continue;
    const reached = key.value.endsWith(UNREACHABLE) ? null : key.value;
    // a Redis-compatible server: the one entry the server says the URL reaches - or, when it can't say, Redis's
    if (item.server && item.id !== cacheEntry(reached)) continue;
    const envs = item.actions.flatMap((a) => (a.type === 'setup' ? a.fields.map((f) => f.env) : []));
    list.push({
      key: `setting:${item.id}`,
      item,
      name: item.name,
      where: key.value,
      state: item.server && !reached ? 'bad' : 'ok',
      stateText: item.server && !reached ? 'Not reachable' : 'Set',
      activity: '',
      detail: { kind: 'setting', rows: rows.filter((r) => envs.includes(r.env)) },
    });
  }
  const order = new Map(ALL_ITEMS.map((item, i) => [item.id, i]));
  list.sort((a, b) => order.get(a.item.id)! - order.get(b.item.id)! || a.name.localeCompare(b.name));
  return { list, pending: connections.isPending };
}
