import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';

import { api, unwrap, unwrapEmpty, unwrapWithEtag, type Schemas } from '@/api/client';
import { rangeKey, rangeQuery, type MetricsRange } from '@/lib/runMetrics';

export type Query = Schemas['Query'];
export type QueryVersion = Schemas['QueryVersion'];
export type ParameterRule = Schemas['ParameterRule'];
export type QueryVersionInput = Schemas['QueryVersionInput'];
export type QueryCreateInput = Schemas['QueryCreateInput'];
export type HistoryEntry = Schemas['HistoryEntry'];
export type QueryStats = Schemas['QueryStats'];
export type QueryMetrics = Schemas['QueryMetrics'];
export type QueryMetricsPoint = Schemas['QueryMetricsPoint'];
export type MetricsWindow = QueryMetrics['window'];

export const keys = {
  all: ['queries'] as const,
  detail: (name: string) => ['queries', 'detail', name] as const,
  history: (name: string, version: number) => ['queries', 'history', name, version] as const,
  stats: (name: string, version?: number) => ['queries', 'stats', name, version ?? 'all'] as const,
  metrics: (name: string, version: number | undefined, range: string) =>
    ['queries', 'metrics', name, version ?? 'all', range] as const,
};

/** A version's plan check, as Check plan, a publish or an import last answered it in this session - nothing stores one
 * on the server. Its own key, outside `queries`, so a refetch after a change doesn't drop it. */
export const planKey = (name: string, version: number) => ['plan-check', name, version] as const;

/** A plan check, and what made it: Check plan (`request`), or the publish or import that checked it. */
export type HeldPlanCheck = QueryPlanCheck & { source: 'request' | 'publish' | 'import' };

export function usePlanCheck(name: string, version: number) {
  return (
    useQuery<HeldPlanCheck | null>({
      queryKey: planKey(name, version),
      queryFn: () => null,
      enabled: false,
      staleTime: Infinity,
      gcTime: Infinity,
    }).data ?? null
  );
}

export function rememberPlanCheck(
  client: QueryClient,
  check: QueryPlanCheck | undefined,
  source: HeldPlanCheck['source'],
) {
  if (check) client.setQueryData<HeldPlanCheck>(planKey(check.query, check.version), { ...check, source });
}

/** What a toast adds when a publish's check found something: '' when it didn't, or wasn't checked. */
export function planNote(check: QueryPlanCheck | undefined) {
  const n = check?.findings.length ?? 0;
  return n ? ` - its plan has ${n} finding${n === 1 ? '' : 's'}: see Query plan on the SQL tab` : '';
}

/** A query with its ETag, so changes made from its screen are conditional (If-Match). */
export function useQueryDetail(name: string | undefined) {
  return useQuery({
    queryKey: keys.detail(name ?? ''),
    queryFn: async () =>
      unwrapWithEtag(await api.GET('/api/v1/queries/{name}', { params: { path: { name: name ?? '' } } })),
    enabled: Boolean(name),
    retry: false,
  });
}

/** A version's newest runs - what the classic detail view's stat tiles, chart and History tab are built from (the
 * same newest-50 window it always showed). */
export function useVersionHistory(name: string, version: number) {
  return useQuery({
    queryKey: keys.history(name, version),
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/queries/{name}/history', {
          params: { path: { name }, query: { version, limit: 50 } },
        }),
      )
        .items.slice()
        .reverse(), // oldest first, as execution_history always was
  });
}

/** A query's figures from every run counted (runcounts.py): one version's, or every version's without `version`.
 * History keeps only each version's newest runs, or a sample of them - its runs are for the list, not for totals. */
export function useQueryStats(name: string, version?: number) {
  return useQuery({
    queryKey: keys.stats(name, version),
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/queries/{name}/stats', {
          params: { path: { name }, query: version === undefined ? {} : { version } },
        }),
      ),
    retry: false,
  });
}

/** A query's availability, latency percentiles, activity, callers and doors over a window or a custom range
 * (runcounts.metrics()): one version's, or every version's without `version`. Read again every minute while it's open. */
export function useQueryMetrics(name: string, version: number | undefined, range: MetricsRange) {
  return useQuery({
    queryKey: keys.metrics(name, version, rangeKey(range)),
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/queries/{name}/metrics', {
          params: {
            path: { name },
            query: version === undefined ? rangeQuery(range) : { version, ...rangeQuery(range) },
          },
        }),
      ),
    placeholderData: (previous) => (previous?.query === name ? previous : undefined), // a range or version switch
    refetchInterval: 60_000,
    retry: false,
  });
}

export type QueryFlow = Schemas['QueryFlow'];
export type QueryPlanCheck = Schemas['QueryPlanCheck'];

/** Tables and joins a version's SQL touches, and sqlglot's formatting of it. */
export async function fetchFlow(name: string, version: number): Promise<QueryFlow> {
  return unwrap(
    await api.GET('/api/v1/queries/{name}/versions/{version}/flow', { params: { path: { name, version } } }),
  );
}

export function useQueryFlow(name: string, version: number, enabled = true) {
  return useQuery({
    queryKey: ['queries', 'flow', name, version],
    queryFn: () => fetchFlow(name, version),
    enabled,
    staleTime: Infinity,
  });
}

function ifMatch(etag: string | null | undefined) {
  return etag ? { 'If-Match': etag } : undefined;
}

export function useQueryActions(name: string) {
  const client = useQueryClient();
  const settle = () => {
    client.invalidateQueries({ queryKey: keys.all });
    client.invalidateQueries({ queryKey: ['collections'] });
  };
  return {
    publish: useMutation({
      mutationFn: async ({ version, etag }: { version: number; etag: string | null }) =>
        unwrap(
          await api.POST('/api/v1/queries/{name}/publish', {
            params: { path: { name }, header: ifMatch(etag) },
            body: { version },
          }),
        ),
      onSuccess: (query) => rememberPlanCheck(client, query.plan_check, 'publish'),
      onSettled: settle,
    }),
    unpublish: useMutation({
      mutationFn: async ({ etag }: { etag: string | null }) =>
        unwrap(
          await api.POST('/api/v1/queries/{name}/unpublish', {
            params: { path: { name }, header: ifMatch(etag) },
          }),
        ),
      onSettled: settle,
    }),
    deleteVersion: useMutation({
      mutationFn: async ({ version, etag }: { version: number; etag: string | null }) =>
        unwrapEmpty(
          await api.DELETE('/api/v1/queries/{name}/versions/{version}', {
            params: { path: { name, version }, header: ifMatch(etag) },
          }),
        ),
      onSettled: settle,
    }),
    deleteQuery: useMutation({
      mutationFn: async ({ etag }: { etag: string | null }) =>
        unwrapEmpty(
          await api.DELETE('/api/v1/queries/{name}', { params: { path: { name }, header: ifMatch(etag) } }),
        ),
      onSettled: settle,
    }),
    move: useMutation({
      mutationFn: async ({ collection, etag }: { collection: string | null; etag: string | null }) =>
        unwrap(
          await api.PATCH('/api/v1/queries/{name}', {
            params: { path: { name }, header: ifMatch(etag) },
            body: { collection },
          }),
        ),
      onSettled: settle,
    }),
    setCacheTtl: useMutation({
      mutationFn: async ({
        version,
        ttl,
        etag,
      }: {
        version: number;
        ttl: number | null;
        etag: string | null;
      }) =>
        unwrap(
          await api.PATCH('/api/v1/queries/{name}/versions/{version}', {
            params: { path: { name, version }, header: ifMatch(etag) },
            body: { cache_ttl: ttl },
          }),
        ),
      onSettled: settle,
    }),
    /** Describe a version's result columns again (ADR 0034) - after a schema change behind it, or a failed describe */
    describe: useMutation({
      mutationFn: async ({ version }: { version: number }) =>
        unwrap(
          await api.POST('/api/v1/queries/{name}/versions/{version}/describe', {
            params: { path: { name, version } },
          }),
        ),
      onSettled: settle,
    }),
    /** EXPLAIN a version (experimental): where its plan reads or sorts a big table - nothing is saved or blocked */
    checkPlan: useMutation({
      mutationFn: async ({ version }: { version: number }) =>
        unwrap(
          await api.POST('/api/v1/queries/{name}/versions/{version}/plan', {
            params: { path: { name, version } },
          }),
        ),
      onSuccess: (check) => rememberPlanCheck(client, check, 'request'),
    }),
    /** The query's own limits, for every caller - changed in place, as cache_ttl is; null clears one */
    setLimits: useMutation({
      mutationFn: async ({
        version,
        limits,
        etag,
      }: {
        version: number;
        limits: { max_concurrent: number | null; rate_limit: string | null; rate_limit_burst: number | null };
        etag: string | null;
      }) =>
        unwrap(
          await api.PATCH('/api/v1/queries/{name}/versions/{version}', {
            params: { path: { name, version }, header: ifMatch(etag) },
            body: limits,
          }),
        ),
      onSettled: settle,
    }),
    /** On its way out: deprecated, its sunset and successor - changed in place; deprecated null undoes all three */
    setLifecycle: useMutation({
      mutationFn: async ({
        version,
        lifecycle,
        etag,
      }: {
        version: number;
        lifecycle: { deprecated: string | null; sunset: string | null; successor: string | null };
        etag: string | null;
      }) =>
        unwrap(
          await api.PATCH('/api/v1/queries/{name}/versions/{version}', {
            params: { path: { name, version }, header: ifMatch(etag) },
            body: lifecycle.deprecated === null ? { deprecated: null } : lifecycle,
          }),
        ),
      onSettled: settle,
    }),
    setRecordParameters: useMutation({
      mutationFn: async ({ version, on, etag }: { version: number; on: boolean; etag: string | null }) =>
        unwrap(
          await api.PATCH('/api/v1/queries/{name}/versions/{version}', {
            params: { path: { name, version }, header: ifMatch(etag) },
            body: { record_parameters: on },
          }),
        ),
      onSettled: settle,
    }),
    setMcp: useMutation({
      mutationFn: async ({ version, mcp, etag }: { version: number; mcp: boolean; etag: string | null }) =>
        unwrap(
          await api.PATCH('/api/v1/queries/{name}/versions/{version}', {
            params: { path: { name, version }, header: ifMatch(etag) },
            body: { mcp },
          }),
        ),
      onSettled: settle,
    }),
  };
}

export type SaveInput =
  | { kind: 'create'; body: QueryCreateInput }
  | { kind: 'version'; name: string; etag: string | null; body: QueryVersionInput };

export function useSaveQuery() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: SaveInput) => {
      if (input.kind === 'create') return unwrap(await api.POST('/api/v1/queries', { body: input.body }));
      return unwrap(
        await api.POST('/api/v1/queries/{name}/versions', {
          params: { path: { name: input.name }, header: ifMatch(input.etag) },
          body: input.body,
        }),
      );
    },
    onSuccess: (query) => rememberPlanCheck(client, query.plan_check, 'publish'),
    onSettled: () => {
      client.invalidateQueries({ queryKey: keys.all });
      client.invalidateQueries({ queryKey: ['collections'] });
    },
  });
}

export function useValidate() {
  return useMutation({
    mutationFn: async (body: QueryVersionInput) =>
      unwrap(await api.POST('/api/v1/queries/validate', { body })),
  });
}
