import { useState } from 'react';

import type { QueryFlow, QueryVersion } from './api';

// Query flow for a query with steps (ADR 0040): a lane per step, in the order they run in one transaction - what it
// writes or reads, what it takes (the call's parameters, an earlier step's column, the item it runs for) and what it
// gives back, with each column a later step takes named on both ends. Pointing at a lane lights the steps it takes
// from and gives to. Best effort, from sqlflow.describe_steps.

type FlowStep = NonNullable<QueryFlow['steps']>[number];
type Link = NonNullable<QueryFlow['links']>[number];

/** What a step takes, each value once: a parameter, an earlier step's column, or a field of its item. */
function takes(step: FlowStep, links: Link[]) {
  const seen = new Set<string>();
  const out: { marker: string; from: 'parameter' | 'step' | 'item'; source?: string }[] = [];
  for (const use of step.parameters) {
    if (seen.has(use.name)) continue;
    seen.add(use.name);
    const [head, field] = use.name.split('.');
    if (field === undefined) out.push({ marker: `:${use.name}`, from: 'parameter' });
    else if (links.some((l) => l.to === step.name && l.from === head && l.column === field))
      out.push({ marker: `:${use.name}`, from: 'step', source: head });
    else out.push({ marker: `:${use.name}`, from: 'item', source: step.for_each ?? head });
  }
  return out;
}

export function StepsFlow({ flow, v }: { flow: QueryFlow; v: QueryVersion }) {
  const steps = flow.steps ?? [];
  const links = flow.links ?? [];
  const result = v.result ?? steps[steps.length - 1]?.name;
  const [lit, setLit] = useState<string | null>(null);
  const near = lit
    ? new Set([
        lit,
        ...links.filter((l) => l.to === lit).map((l) => l.from),
        ...links.filter((l) => l.from === lit).map((l) => l.to),
      ])
    : null;
  return (
    <ol className="steps-flow" aria-label="Steps, in the order they run">
      {steps.map((step, i) => {
        const gives = step.gives.length ? step.gives : step.outputs.map((o) => o.name);
        const tables = step.sources.map((s) => (s.schema ? `${s.schema}.${s.table}` : s.table));
        const [target, ...read] = step.writes ? tables : [null, ...tables];
        return (
          <li
            key={step.name}
            className={near ? (near.has(step.name) ? 'lit' : 'dim') : undefined}
            aria-label={`Step ${i + 1}: ${step.name}`}
            tabIndex={0}
            onMouseEnter={() => setLit(step.name)}
            onMouseLeave={() => setLit(null)}
            onFocus={() => setLit(step.name)}
            onBlur={() => setLit(null)}
          >
            <div className="steps-flow-head">
              <span className="steps-flow-n">{i + 1}</span>
              <span className="mono">{step.name}</span>
              <span className={step.writes ? 'tag warn-tag' : 'tag'}>{step.writes ?? 'reads'}</span>
              {step.name === result ? <span className="tag ok">answers the call</span> : null}
            </div>
            {step.for_each ? (
              <div className="hint">
                once per item of <span className="mono">{step.for_each}</span>, as{' '}
                <span className="mono">{step.as}</span>
              </div>
            ) : null}
            {step.error ? <div className="hint">{step.error}</div> : null}
            <dl className="steps-flow-facts">
              {target ? (
                <>
                  <dt>{step.writes === 'DELETE' ? 'From' : 'Into'}</dt>
                  <dd className="mono">{target}</dd>
                </>
              ) : null}
              {read.length ? (
                <>
                  <dt>Reads</dt>
                  <dd className="mono">{read.join(', ')}</dd>
                </>
              ) : null}
              <dt>Takes</dt>
              <dd>
                {takes(step, links).map((t) => (
                  <span
                    key={t.marker}
                    className={`tag mono step-take ${t.from}`}
                    title={
                      t.from === 'step'
                        ? `From step ${t.source}'s row`
                        : t.from === 'item'
                          ? `A field of each item of ${t.source}`
                          : 'A parameter the call passes'
                    }
                  >
                    {t.marker}
                    {t.from === 'step' ? ` ← ${t.source}` : ''}
                  </span>
                ))}
                {step.parameters.length === 0 ? <span className="dim">nothing</span> : null}
              </dd>
              <dt>Gives</dt>
              <dd>
                {gives.length ? (
                  gives.map((column) => {
                    const to = links
                      .filter((l) => l.from === step.name && l.column === column)
                      .map((l) => l.to);
                    return (
                      <span key={column} className={`tag mono${to.length ? ' step-give' : ''}`}>
                        {column}
                        {to.length ? ` → ${to.join(', ')}` : ''}
                      </span>
                    );
                  })
                ) : (
                  <span className="dim">no rows</span>
                )}
              </dd>
            </dl>
          </li>
        );
      })}
    </ol>
  );
}
