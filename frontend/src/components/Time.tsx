import type { ReactNode } from 'react';

import { useFormatTime } from '@/lib/useFormatTime';

// A server timestamp, shown as Settings > Appearance says: in this computer's time zone, UTC or the server's, as a date
// and time or as "5 min ago". The tooltip always has the exact time and its zone.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A server timestamp in a <time>; `fallback` when there is none. A value that isn't a date and time is shown as is.
 * `seconds={false}` leaves the seconds off a date and time where they are only noise (the tooltip keeps them);
 * `short` writes its date as "Nov 28" - no year, for a list of recent things. */
export function Time({
  value,
  fallback = '—',
  seconds = true,
  short = false,
  relative = false,
}: {
  value: string | null | undefined;
  fallback?: ReactNode;
  seconds?: boolean;
  short?: boolean;
  /** "12 days ago" whatever the Time format preference - a month or more back, the date. */
  relative?: boolean;
}) {
  const format = useFormatTime(true, relative);
  if (!value) return <>{fallback}</>;
  const t = format(value);
  if (!t) return <time>{value}</time>;
  let text = seconds ? t.text : t.text.replace(/^(\d{4}-\d\d-\d\d \d\d:\d\d):\d\d$/, '$1');
  if (short)
    text = text.replace(
      /^\d{4}-(\d\d)-(\d\d) /,
      (_, month: string, day: string) => `${MONTHS[Number(month) - 1]} ${Number(day)}, `,
    );
  return (
    <time dateTime={t.iso} title={t.title}>
      {text}
    </time>
  );
}
