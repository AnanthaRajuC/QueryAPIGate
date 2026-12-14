import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

// What the New API key and New role screens share: a titled section of the form, and the summary beside it of what
// the key or role will be able to do (its lines from summary.ts). The New screens - API key, role, API, Use template,
// administrator, workspace - show their sections as tabs (FormTabs), one at a time, rather than one under another.

export function Section({ title, sub, children }: { title: string; sub?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section className="panel newkey-section" aria-labelledby={id}>
      <div className="panel-bar">
        <h2 id={id}>{title}</h2>
        {sub ? <span className="hint">{sub}</span> : null}
      </div>
      <div className="form newkey-body">{children}</div>
    </section>
  );
}

/** The summary's facts, as a list. */
export function SummaryFacts({ lines }: { lines: [string, ReactNode][] }) {
  return (
    <>
      {lines.map(([term, text]) => (
        <div key={term}>
          <dt>{term}</dt>
          <dd>{text}</dd>
        </div>
      ))}
    </>
  );
}

export function Cautions({ cautions }: { cautions: string[] }) {
  return cautions.length ? (
    <ul className="newkey-cautions" aria-label="Worth a second look">
      {cautions.map((c) => (
        <li key={c}>{c}</li>
      ))}
    </ul>
  ) : null;
}

export interface FormTab {
  id: string;
  title: string;
  sub?: ReactNode;
  body: ReactNode;
  /** A count or word beside the title, as "2" for two choices made. */
  badge?: ReactNode;
}

/**
 * A New screen's sections as tabs: the tab bar, then the chosen tab's section alone, with Back and Next under it.
 * Every tab stays mounted (hidden when not chosen), so what's typed in one is kept while another is shown, and a
 * form's submit still sees every field.
 */
export function FormTabs({
  label,
  tabs,
  active,
  onSelect,
}: {
  label: string;
  tabs: FormTab[];
  active: string;
  onSelect: (id: string) => void;
}) {
  const prefix = useId().replace(/:/g, '');
  const list = useRef<HTMLDivElement>(null);
  const at = Math.max(
    0,
    tabs.findIndex((t) => t.id === active),
  );
  const shown = tabs[at]?.id;
  const go = (to: number) => {
    onSelect(tabs[to]!.id);
    list.current?.querySelector<HTMLButtonElement>(`#${prefix}-tab-${tabs[to]!.id}`)?.focus();
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const last = tabs.length - 1;
    const to =
      e.key === 'ArrowRight'
        ? (at + 1) % tabs.length
        : e.key === 'ArrowLeft'
          ? (at + last) % tabs.length
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? last
              : null;
    if (to === null) return;
    e.preventDefault();
    go(to);
  };
  const prev = tabs[at - 1];
  const next = tabs[at + 1];
  return (
    <section className="panel newkey-section newkey-tabs">
      <div className="subtabs" role="tablist" aria-label={label} ref={list} onKeyDown={onKey}>
        {tabs.map((t, i) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`${prefix}-tab-${t.id}`}
            aria-selected={shown === t.id}
            aria-controls={`${prefix}-${t.id}`}
            tabIndex={shown === t.id ? 0 : -1}
            className={shown === t.id ? 'on' : undefined}
            onClick={() => onSelect(t.id)}
          >
            <span className="newkey-step" aria-hidden="true">
              {i + 1}
            </span>
            {t.title}
            {t.badge !== undefined && t.badge !== null ? (
              <>
                {' '}
                <span className="count">{t.badge}</span>
              </>
            ) : null}
          </button>
        ))}
      </div>
      {tabs.map((t) => (
        <div
          key={t.id}
          role="tabpanel"
          id={`${prefix}-${t.id}`}
          aria-labelledby={`${prefix}-tab-${t.id}`}
          data-form-tab={t.id}
          hidden={shown !== t.id}
        >
          {t.sub ? <p className="hint newkey-tab-sub">{t.sub}</p> : null}
          <div className="form newkey-body">{t.body}</div>
        </div>
      ))}
      {prev || next ? (
        <div className="newkey-steps">
          {prev ? (
            <button type="button" className="btn ghost sm" onClick={() => onSelect(prev.id)}>
              ← {prev.title}
            </button>
          ) : (
            <span />
          )}
          {next ? (
            <button type="button" className="btn sm" onClick={() => onSelect(next.id)}>
              Next: {next.title} →
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
