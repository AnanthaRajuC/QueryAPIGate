// What a query's Cache, Limits, Lifecycle and Connect tabs (cacheTab.tsx, limitsTab.tsx, lifecycleTab.tsx,
// connectTab.tsx) work out from its settings: a rate limit read as config.py reads it, a span of seconds in words,
// a size, the days to a date and the headers a deprecated query answers with (lifecycle.py headers()).

export const RATE_UNITS = { second: 1, minute: 60, hour: 3600, day: 86400 } as const;
export type RateUnit = keyof typeof RATE_UNITS;

/** A rate limit, "100/minute", as config.py's _RATE_RE reads it - or null when it doesn't. */
export function parseRate(text: string): { count: number; unit: RateUnit; perSecond: number } | null {
  const match = /^\s*(\d+)\s*\/\s*(second|minute|hour|day)s?\s*$/i.exec(text);
  if (!match) return null;
  const count = Number(match[1]);
  const unit = match[2]!.toLowerCase() as RateUnit;
  return { count, unit, perSecond: count / RATE_UNITS[unit] };
}

/** A rate a second in words: "10 a second", "about 1.7 a second", "about 6 an hour". */
export function rateWords(perSecond: number): string {
  const round = (n: number) => (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10);
  const about = (n: number) => (Number.isInteger(n) ? '' : 'about ') + String(round(n));
  if (perSecond >= 1) return `${about(perSecond)} a second`;
  if (perSecond * 60 >= 1) return `${about(perSecond * 60)} a minute`;
  if (perSecond * 3600 >= 1) return `${about(perSecond * 3600)} an hour`;
  return `${about(perSecond * 86400)} a day`;
}

/** Seconds in words: "45 s", "5 min", "1 h 30 min", "2 days". */
export function duration(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return s ? `${m} min ${s} s` : `${m} min`;
  }
  if (seconds < 86400) {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    return m ? `${h} h ${m} min` : `${h} h`;
  }
  const d = Math.round(seconds / 86400);
  return d === 1 ? '1 day' : `${d} days`;
}

/** A size in bytes, in the unit that suits it. */
export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Whole days from `from` to `to`, both YYYY-MM-DD: negative when `to` is before. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86_400_000);
}

/** "today", "in 3 days", "12 days ago". */
export function inDays(days: number): string {
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'yesterday';
  return days > 0 ? `in ${days} days` : `${-days} days ago`;
}

/** Where a successor is: a saved query's /q/ path, or a path or URL as given (lifecycle.py successor_url()). */
export function successorUrl(successor: string): string {
  return /^(https?:\/\/|\/)/.test(successor) ? successor : `/q/${encodeURIComponent(successor)}`;
}

/** The headers a call to a deprecated query answers with (lifecycle.py headers()): Deprecation as @<unix seconds> of
 * its day's midnight UTC, Sunset as an HTTP date, and a Link to its successor. */
export function lifecycleHeaders(deprecated: string, sunset: string | null, successor: string | null) {
  const midnight = (day: string) => Date.parse(day + 'T00:00:00Z');
  const out: [string, string][] = [['Deprecation', `@${Math.floor(midnight(deprecated) / 1000)}`]];
  if (sunset) out.push(['Sunset', new Date(midnight(sunset)).toUTCString()]);
  if (successor) out.push(['Link', `<${successorUrl(successor)}>; rel="successor-version"`]);
  return out;
}

/** The formats a saved query answers in (formats.py FORMATTERS), ?format= - JSON unless asked. */
export const FORMATS = ['json', 'csv', 'tsv', 'ndjson', 'xml', 'yaml', 'xlsx', 'parquet'] as const;
