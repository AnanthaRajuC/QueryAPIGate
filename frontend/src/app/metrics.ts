import { useQuery } from '@tanstack/react-query';

import { api, apiFetch, unwrap } from '@/api/client';
import {
  addReading,
  apiCallCounts,
  callRate,
  metricGauge,
  parseMetricsText,
  type Reading,
  type Series,
} from '@/lib/metrics';

import { useMe } from './data';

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

/** What the server is doing, for the sidebar: its API calls a second and uptime, from /metrics every 5 seconds while
 * the tab is visible - for a role that may read it, or `live` stays null. */
export function useServerPulse() {
  const me = useMe();
  const enabled = Boolean(me.data?.capabilities.includes('observe') && me.data.server_wide);
  const pulse = useQuery({
    queryKey: ['metrics', 'pulse'],
    queryFn: async ({ client, queryKey }): Promise<{ readings: Reading[]; uptime: number | null } | null> => {
      const response = await apiFetch('/metrics');
      if (response.status >= 500) throw new Error(`HTTP ${response.status}`);
      if (!response.ok) return null; // not this role's to read after all: the poll stops
      const series = parseMetricsText(await response.text());
      const started = metricGauge(series, 'process_start_time_seconds');
      const before = client.getQueryData<{ readings: Reading[] } | null>(queryKey)?.readings ?? [];
      // by the server's clock, where it gives one: this machine's may be off
      const now = Date.parse(response.headers.get('Date') ?? '') || Date.now();
      return {
        readings: addReading(before, { at: Date.now(), started, calls: apiCallCounts(series).total }),
        uptime: started ? now / 1000 - started : null, // an older instance, in a rolling upgrade, doesn't say
      };
    },
    refetchInterval: ({ state }) => (state.data === null ? false : 5000),
    retry: 1,
    enabled,
  });
  const instances = useQuery({
    queryKey: ['instances', 'count'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/instances')).items.filter((i) => i.role === 'serve').length,
    refetchInterval: 60_000,
    retry: false,
    enabled,
  });
  return {
    live: pulse.data ? { rate: callRate(pulse.data.readings), uptime: pulse.data.uptime } : null,
    failing: pulse.isError,
    several: (instances.data ?? 1) > 1,
  };
}
