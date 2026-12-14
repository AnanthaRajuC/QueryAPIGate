import { useQuery } from '@tanstack/react-query';

import { api, apiFetch, unwrap } from '@/api/client';
import type { components } from '@/api/schema';
import { callRate, parseMetricsText, type Series } from '@/lib/metrics';
import { rangeKey, rangeQuery, type MetricsRange } from '@/lib/runMetrics';

import { useMe } from './data';
import { useLive } from './live';

// /metrics, parsed - shared by Home, Caching and Metrics, as the classic UI's one metricsSeries was. Loaded once
// and kept until a Refresh; the two connection-pool gauges have their own 2s poll while a screen shows them.

async function fetchSeries(): Promise<Series[]> {
  const response = await apiFetch('/metrics');
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return parseMetricsText(await response.text());
}

export function useMetricsSeries() {
  return useQuery({ queryKey: ['metrics'], queryFn: fetchSeries, retry: false, staleTime: Infinity });
}

export function usePoolPoll(enabled: boolean) {
  return useQuery({
    queryKey: ['metrics', 'pool'],
    queryFn: fetchSeries,
    retry: false,
    refetchInterval: 2000,
    enabled,
  });
}

/** What the server is doing, for the sidebar: its API calls a second and uptime, from the shared poll (app/live.ts)
 * every 5 seconds - for a role that may read /metrics, or `live` stays null. */
export function useServerPulse() {
  const me = useMe();
  const enabled = Boolean(me.data?.capabilities.includes('observe') && me.data.server_wide);
  const pulse = useLive(5000);
  const instances = useQuery({
    queryKey: ['instances', 'count'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/instances')).items.filter((i) => i.role === 'serve').length,
    refetchInterval: 60_000,
    retry: false,
    enabled,
  });
  return {
    live: pulse.data ? { rate: callRate(pulse.data.snaps), uptime: pulse.data.uptime } : null,
    failing: pulse.isError,
    several: (instances.data ?? 1) > 1,
  };
}

export type RunMetrics = components['schemas']['RunMetrics'];

/** Every saved query of the workspace together over a window or a custom range (GET /api/v1/metrics,
 * runcounts.metrics()): what Observability's Metrics charts. Read again every minute while it's open. */
export function useRunMetrics(range: MetricsRange) {
  return useQuery({
    queryKey: ['run-metrics', rangeKey(range)],
    queryFn: async () => unwrap(await api.GET('/api/v1/metrics', { params: { query: rangeQuery(range) } })),
    placeholderData: (previous) => previous, // a range switch keeps the last one until the next is in
    refetchInterval: 60_000,
    retry: false,
  });
}
