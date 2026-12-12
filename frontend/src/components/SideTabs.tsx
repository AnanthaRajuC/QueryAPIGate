import { useRef, type KeyboardEvent, type ReactNode } from 'react';

// Tabs listed down the left of a panel, the tab picked shown beside them alone: a query's SQL, Metrics and Access tabs.
// A vertical tablist - up and down (and Home, End) move between the tabs. Each tab's panel is the caller's: give it
// role="tabpanel", id `${prefix}-${id}` and aria-labelledby `${prefix}-tab-${id}`.
// Styled by classic.css (.vtabbed, .vtabs).

export interface SideTab<Id extends string> {
  id: Id;
  label: string;
  icon?: ReactNode;
  /** A count beside the label, as Access gives its API keys and roles. */
  count?: number;
  /** A word under the label: "experimental", as the SQL tab's result columns and query plan are. */
  tag?: string;
}

export function SideTabs<Id extends string>({
  label,
  prefix,
  tabs,
  active,
  onSelect,
}: {
  label: string;
  /** Prefixes the tabs' ids and their panels'. */
  prefix: string;
  tabs: SideTab<Id>[];
  active: Id;
  onSelect: (id: Id) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = tabs.findIndex((t) => t.id === active);
    const last = tabs.length - 1;
    const to =
      e.key === 'ArrowDown'
        ? (at + 1) % tabs.length
        : e.key === 'ArrowUp'
          ? (at + last) % tabs.length
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? last
              : null;
    if (to === null) return;
    e.preventDefault();
    onSelect(tabs[to]!.id);
    list.current?.querySelector<HTMLButtonElement>(`#${prefix}-tab-${tabs[to]!.id}`)?.focus();
  };
  return (
    <div
      className="vtabs"
      role="tablist"
      aria-label={label}
      aria-orientation="vertical"
      ref={list}
      onKeyDown={onKey}
    >
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          id={`${prefix}-tab-${t.id}`}
          aria-selected={active === t.id}
          aria-controls={`${prefix}-${t.id}`}
          tabIndex={active === t.id ? 0 : -1}
          className={active === t.id ? 'on' : undefined}
          onClick={() => onSelect(t.id)}
        >
          {t.icon ? <span className="vtab-icon">{t.icon}</span> : null}
          <span className="vtab-label">
            {t.label}
            {/* on a line of its own under the label, so the label isn't cut short */}
            {t.tag ? (
              <>
                {' '}
                <span className="vtab-tag">{t.tag}</span>
              </>
            ) : null}
          </span>
          {/* a space before the count, so it's read "API keys 1" */}
          {t.count === undefined ? null : (
            <>
              {' '}
              <span className="count">{t.count}</span>
            </>
          )}
        </button>
      ))}
    </div>
  );
}
