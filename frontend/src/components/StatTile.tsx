import type { ReactNode } from 'react';

/** One tile of a .stat-tiles strip (ui.py statTile): a label and a value; `live` marks one kept current by a poll. A
 * `unit` sits small after the value, and a `sub` line under it says more. */
export function StatTile({
  label,
  value,
  unit,
  sub,
  warn,
  id,
  live,
  title,
}: {
  label: string;
  value: string | number;
  unit?: string;
  sub?: ReactNode;
  warn?: boolean;
  id?: string;
  live?: boolean;
  /** What the number counts, on hover. */
  title?: string;
}) {
  return (
    <div className="stat-tile" title={title}>
      <div className="label">
        {label}
        {live ? <span className="live-dot" title="Live" /> : null}
      </div>
      {unit ? (
        <div className={'value' + (warn ? ' warn' : '')}>
          <span id={id}>{String(value)}</span>
          <small className="unit"> {unit}</small>
        </div>
      ) : (
        <div className={'value' + (warn ? ' warn' : '')} id={id}>
          {String(value)}
        </div>
      )}
      {sub ? <div className="sub">{sub}</div> : null}
    </div>
  );
}
