// /metrics (Prometheus text), parsed in the browser as the classic Metrics screen does (ui.py parseMetricsText,
// metricSum, metricGauge, metricGroupSum): this process's own counters and gauges since it started, no history.

export interface Series {
  name: string;
  labels: Record<string, string>;
  value: number;
}

export function parseMetricsText(text: string): Series[] {
  const series: Series[] = [];
  text.split('\n').forEach((line) => {
    if (!line || line.startsWith('#')) return;
    const m = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{([^}]*)\})?\s+([0-9eE+\-.]+)\s*$/);
    if (!m) return;
    const labels: Record<string, string> = {};
    for (const [, k, v] of (m[3] ?? '').matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g)) {
      labels[k!] = v!.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    series.push({ name: m[1]!, labels, value: Number(m[4]) });
  });
  return series;
}

export function metricSum(
  series: Series[],
  name: string,
  filter?: (labels: Record<string, string>) => boolean,
) {
  return series
    .filter((s) => s.name === name && (!filter || filter(s.labels)))
    .reduce((a, s) => a + s.value, 0);
}

export function metricGauge(series: Series[], name: string) {
  return series.find((s) => s.name === name)?.value ?? 0;
}

export function metricGroupSum(series: Series[], name: string, labelKey: string) {
  const totals: Record<string, number> = {};
  series
    .filter((s) => s.name === name)
    .forEach((s) => {
      const key = s.labels[labelKey] || '(none)';
      totals[key] = (totals[key] ?? 0) + s.value;
    });
  return totals;
}

// The calls that are the gateway's work: REST's /q/<name>, /execute_sql and /execute_mongo - a data plane's runs are
// reported to Python and counted under /q/'s - and MCP's tool calls. Not the Console's own requests (its pages, its
// Management API calls, this poll of /metrics), health checks, or MCP's transport requests (mcp.http), which carry
// the tool calls counted separately.
const API_ENDPOINTS = new Set([
  'api.run_named_query',
  'api.execute_sql_endpoint',
  'api.execute_mongo_endpoint',
]);

export function isApiCall(labels: Record<string, string>) {
  const endpoint = labels.endpoint ?? '';
  return API_ENDPOINTS.has(endpoint) || (labels.method === 'MCP' && endpoint !== 'mcp.http');
}

/** API calls (isApiCall()) since this process started: in all, failed on the server's side (5xx - a database or
 * gateway failure), and refused for the caller's own mistake (4xx - a bad parameter, no key, a rate limit). */
export function apiCallCounts(series: Series[]) {
  const status = (labels: Record<string, string>) => (labels.status ?? '')[0];
  const calls = (match?: string) =>
    metricSum(
      series,
      'queryapigate_requests_total',
      (labels) => isApiCall(labels) && (match === undefined || status(labels) === match),
    );
  return { total: calls(), serverErrors: calls('5'), clientErrors: calls('4') };
}
