import { useQuery } from '@tanstack/react-query';

import { apiFetch } from '@/api/client';
import { getWorkspace } from '@/auth/workspace';
import { keep, snapshot, type Snapshot } from '@/lib/live';
import { parseMetricsText } from '@/lib/metrics';

import { useMe } from './data';

/** The server's counters, read every `every` ms while the tab is visible, as snapshots of the last five minutes
 * (lib/live.ts). One poll for every screen: the sidebar's card asks every 5 seconds, Home every 2, and the query runs
 * at the quicker while both are open. For a role that may read /metrics - a server-wide one - or `data` stays null;
 * `uptime` by the server's clock where it gives one, and `started` the instant it started (ms). */
export function useLive(every: number) {
  const me = useMe();
  const enabled = Boolean(me.data?.capabilities.includes('observe') && me.data.server_wide);
  return useQuery({
    queryKey: ['metrics', 'live'],
    queryFn: async ({
      client,
      queryKey,
    }): Promise<{
      snaps: Snapshot[];
      uptime: number | null;
      started: number | null;
    } | null> => {
      const response = await apiFetch('/metrics');
      if (response.status >= 500) throw new Error(`HTTP ${response.status}`);
      if (!response.ok) return null; // not this role's to read after all: the poll stops
      const next = snapshot(parseMetricsText(await response.text()), Date.now(), getWorkspace());
      const before = client.getQueryData<{ snaps: Snapshot[] } | null>(queryKey)?.snaps ?? [];
      // this machine's clock may be off
      const now = Date.parse(response.headers.get('Date') ?? '') || Date.now();
      return {
        snaps: keep(before, next),
        uptime: next.started ? now / 1000 - next.started : null, // an older instance, in a rolling upgrade, doesn't say
        started: next.started ? next.started * 1000 : null,
      };
    },
    refetchInterval: ({ state }) => (state.data === null ? false : every),
    retry: 1,
    enabled,
  });
}
