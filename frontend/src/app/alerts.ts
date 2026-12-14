import { useQuery } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';

import { api, unwrap, type Schemas } from '@/api/client';

// The alerts feed (GET /api/v1/alerts) as this browser sees it: checked every minute, minus the ones dismissed here.
// A dismissal holds while its alert keeps being reported; once the condition clears, the dismissal is forgotten, so
// the same problem coming back later is shown again. Dismissals also lapse after 30 days.

export type Alert = Schemas['Alert'];

const KEY = 'queryapigate-ui-dismissed-alerts';
const LAPSE_MS = 30 * 24 * 60 * 60 * 1000;

const listeners = new Set<() => void>();
let cached: { raw: string | null; value: Record<string, number> } | null = null;

function stored(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function readDismissed(): Record<string, number> {
  const raw = stored();
  if (cached && cached.raw === raw) return cached.value;
  let value: Record<string, number> = {};
  try {
    value = (JSON.parse(raw || '{}') as Record<string, number>) || {};
  } catch {
    // unreadable: nothing dismissed
  }
  cached = { raw, value };
  return value;
}

function writeDismissed(value: Record<string, number>) {
  try {
    localStorage.setItem(KEY, JSON.stringify(value));
  } catch {
    cached = { raw: null, value }; // storage unavailable: kept for this page only
  }
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

export function dismissAlert(id: string) {
  writeDismissed({ ...readDismissed(), [id]: Date.now() });
}

export function restoreAlert(id: string) {
  const rest = { ...readDismissed() };
  delete rest[id];
  writeDismissed(rest);
}

export function useAlerts() {
  return useQuery({
    queryKey: ['alerts'],
    queryFn: async () => unwrap(await api.GET('/api/v1/alerts')),
    refetchInterval: 60_000,
    retry: false,
  });
}

/** The feed split into what still needs attention and what was dismissed here; `urgent` counts critical + warning. */
export function useAlertFeed() {
  const query = useAlerts();
  const dismissed = useSyncExternalStore(subscribe, readDismissed);
  const items = query.data?.items;
  useEffect(() => {
    if (!items) return;
    const now = Date.now();
    const reported = new Set(items.map((a) => a.id));
    const current = readDismissed();
    const kept = Object.fromEntries(
      Object.entries(current).filter(([id, at]) => reported.has(id) && now - at < LAPSE_MS),
    );
    if (Object.keys(kept).length !== Object.keys(current).length) writeDismissed(kept);
  }, [items]);
  const active = (items ?? []).filter((a) => !(a.id in dismissed));
  const hidden = (items ?? []).filter((a) => a.id in dismissed);
  return {
    query,
    active,
    dismissed: hidden,
    urgent: active.filter((a) => a.severity !== 'info').length,
    critical: active.some((a) => a.severity === 'critical'),
  };
}

/** The Alerts screen's tabs after All: one per check, each listing the alert kinds it covers and what it watches. */
export const ALERT_TABS: { id: string; label: string; kinds: Alert['kind'][]; about: string }[] = [
  {
    id: 'key-expiry',
    label: 'Key expiry',
    kinds: ['key_expired', 'key_expiring'],
    about:
      'Active API keys that have expired, or expire within 7 days - their callers are refused from then on.',
  },
  {
    id: 'unused-keys',
    label: 'Unused keys',
    kinds: ['key_unused'],
    about:
      'Active API keys not used for QUERYAPIGATE_ALERT_KEY_UNUSED_DAYS (default 90) - risk without benefit.',
  },
  {
    id: 'connections',
    label: 'Failing connections',
    kinds: ['connection_failing'],
    about:
      'Connections whose last 3 runs in 24 hours all failed for a connection reason - the database unreachable, a ' +
      'driver missing, settings incomplete. Bad SQL on a working connection is not counted here.',
  },
  {
    id: 'query-errors',
    label: 'Query errors',
    kinds: ['query_errors'],
    about:
      'Saved queries where at least QUERYAPIGATE_ALERT_ERROR_RATE% (default 20) of their last 50 runs in 7 days ' +
      'failed, once they have 10 runs or more.',
  },
  {
    id: 'slow-queries',
    label: 'Slow queries',
    kinds: ['query_slow', 'query_timeouts', 'query_share'],
    about:
      'Saved queries whose typical (median) run is over QUERYAPIGATE_SLOW_QUERY_THRESHOLD, that timed out in the ' +
      'last 24 hours, or that were refused for holding their share of the server (QUERYAPIGATE_QUERY_SHARE).',
  },
  {
    id: 'rate-limits',
    label: 'Rate limits',
    kinds: ['key_rate_limited', 'client_rate_limited', 'query_limited', 'quota_nearly_used'],
    about:
      'API keys refused by their own rate_limit, client addresses refused by QUERYAPIGATE_RATE_LIMIT, and saved ' +
      'queries refused by their own rate_limit or max_concurrent, 10 times or more in the last hour (counted by ' +
      'this server since it started) - and keys that have used 80% or all of a usage quota.',
  },
  {
    id: 'delivery',
    label: 'Delivery',
    kinds: ['export_failing', 'webhook_failing'],
    about:
      'Exports whose newest run failed, and webhooks that have acknowledged nothing for 24 hours - nothing new ' +
      'reaches them until fixed.',
  },
  {
    id: 'agents',
    label: 'Agents',
    kinds: ['agent_unusual_volume', 'writes_awaiting_approval'],
    about:
      'AI agents that read at least QUERYAPIGATE_ALERT_AGENT_ROWS rows (default 10,000) over MCP in the last hour, ' +
      'ten times their own usual hour - and writes they asked to make, waiting for a person to approve them.',
  },
  {
    id: 'sign-in',
    label: 'Sign-in',
    kinds: ['sso_unreachable', 'break_glass_used'],
    about:
      'Console sign-in through SSO being down, and the shared break-glass key being used once named owners exist.',
  },
  {
    id: 'open-access',
    label: 'Open access',
    kinds: ['open_server'],
    about: 'Whether the server runs with no API key at all, letting anyone query and change it.',
  },
  {
    id: 'audit-log',
    label: 'Audit log',
    kinds: ['audit_chain_broken', 'audit_delivery_behind'],
    about:
      "The audit log's hash chain not verifying - an entry changed, removed, inserted or reordered since it was " +
      'written (checked every 5 minutes) - and a SIEM output more than 5 minutes behind, or failing.',
  },
  {
    id: 'secrets',
    label: 'Secrets',
    kinds: ['secret_provider_failing', 'encryption_key_rotation_incomplete'],
    about:
      'A secret provider - a file, Vault, AWS - failing for 5 minutes, and a rotation of ' +
      'QUERYAPIGATE_ENCRYPTION_KEY that is not finished: passwords still encrypted with an old key (run queryapigate ' +
      'rekey), or old keys still listed once nothing uses them.',
  },
  {
    id: 'instances',
    label: 'Instances',
    kinds: [
      'instances_not_shared',
      'instances_cache_differs',
      'instances_versions_differ',
      'rate_limits_not_shared',
    ],
    about:
      'Several instances on one store: without Redis to share rate limits, on different cache servers, on different ' +
      'versions, or counting rate ' +
      'limits each on its own because Redis failed a check in the last 10 minutes.',
  },
  {
    id: 'run-history',
    label: 'Run history',
    kinds: ['history_failed', 'history_dropped'],
    about: 'Runs that could not be recorded, or were dropped because the store could not keep up.',
  },
];

/** The tab an alert kind belongs to. */
export function alertTab(kind: string): string {
  return ALERT_TABS.find((t) => (t.kinds as string[]).includes(kind))?.id ?? 'all';
}
