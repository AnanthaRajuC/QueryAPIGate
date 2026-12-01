/** A rate limit as the lists and the key's page show it: "100/minute · burst 20", or the server's. */
export function rateLimitText(entry: { rate_limit?: string | null; rate_limit_burst?: number | null }) {
  if (!entry.rate_limit) return 'server default';
  return entry.rate_limit_burst ? `${entry.rate_limit} · burst ${entry.rate_limit_burst}` : entry.rate_limit;
}
