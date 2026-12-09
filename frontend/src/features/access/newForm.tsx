import { useId, type ReactNode } from 'react';

// What the New API key and New role screens share: a titled section of the form, and the summary beside it of what
// the key or role will be able to do (its lines from summary.ts).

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
