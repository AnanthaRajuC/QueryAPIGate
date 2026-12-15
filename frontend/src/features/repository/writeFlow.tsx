import { useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { QueryFlow, QueryVersion } from './api';
import { breakable } from './breakable';
import { QF_MAX } from './queryFlowModel';
import { AccessPill, type Reach } from './reach';
import { wfRelated, writeFlowModel, type WfModel, type WfStatement } from './writeFlowModel';

// Query flow for an API that writes, or runs steps (ADR 0040): what the call sends, then each statement in the order
// it runs - the table it changes, a row per column with the value that goes in, its conditions, what it gives back -
// and what the call gets back (SQL tab) or who can call it (Access tab). Statements stand one under another, so any
// number fit the panel; a line joins each value to the rows it goes into, and one that a later statement takes from
// an earlier one's row (a new id) loops down their right side. Pointing at a row or a box lights its lines.

const VERB: Record<string, string> = {
  INSERT: 'INSERT into',
  UPDATE: 'UPDATE',
  DELETE: 'DELETE from',
  MERGE: 'MERGE into',
};
const KIND: Record<string, string> = {
  INSERT: 'wf-insert',
  UPDATE: 'wf-update',
  DELETE: 'wf-delete',
  MERGE: 'wf-merge',
};

type Line = { d: string; from: string; to: string; kind: string };

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function summary(model: WfModel) {
  const writes = model.statements.filter((s) => s.writes).length;
  const reads = model.statements.length - writes;
  const lists = model.inputs.filter((i) => i.list);
  const values = model.inputs.filter((i) => !i.list).reduce((n, i) => n + i.fields.length, 0);
  return [
    [writes ? count(writes, 'write') : '', reads ? count(reads, 'read') : ''].filter(Boolean).join(' and '),
    values ? `${count(values, 'value')} in` : '',
    lists.length ? `${count(lists.length, 'list')} in` : '',
    model.outputs.length ? `${count(model.outputs.length, 'column')} back` : 'no rows back',
  ]
    .filter(Boolean)
    .join(' · ');
}

export function WriteFlow({ flow, v, reach }: { flow: QueryFlow; v: QueryVersion; reach: Reach | null }) {
  const model = useMemo(() => writeFlowModel(flow, v), [flow, v]);
  const wrap = useRef<HTMLDivElement>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [pointed, setPointed] = useState<string | null>(null);
  const keys = reach ? reach.keys.slice(0, QF_MAX.outputs) : [];
  const roles = reach ? reach.roles.slice(0, Math.max(0, QF_MAX.outputs - keys.length)) : [];
  const omitted = reach ? reach.keys.length - keys.length + (reach.roles.length - roles.length) : 0;

  useLayoutEffect(() => {
    const root = wrap.current;
    if (!root) return;
    const draw = () => {
      const b = root.getBoundingClientRect();
      const end = (id: string, right: boolean) => {
        const a = root.querySelector(`[data-wf="${CSS.escape(id)}"]`)?.getBoundingClientRect();
        return (
          a && { x: (right ? a.right : a.left) - b.left + root.scrollLeft, y: a.top - b.top + a.height / 2 }
        );
      };
      const out: Line[] = [];
      model.edges.forEach((e) => {
        const loop = e.kind === 'loop';
        const p1 = end(e.from, true);
        const p2 = end(e.to, loop);
        if (!p1 || !p2) return;
        const mx = loop ? Math.max(p1.x, p2.x) + 22 : (p1.x + p2.x) / 2;
        out.push({
          d: `M ${p1.x} ${p1.y} C ${mx} ${p1.y}, ${mx} ${p2.y}, ${p2.x} ${p2.y}`,
          from: e.from,
          to: e.to,
          kind: e.kind,
        });
      });
      setLines(out);
      setBox({ w: root.scrollWidth, h: root.scrollHeight });
    };
    draw();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(draw);
    watch.observe(root);
    return () => watch.disconnect();
  }, [model, reach]);

  const lit = pointed ? wfRelated(model, pointed) : null;
  const state = (id: string) => (!lit ? '' : lit.has(id) ? ' on' : ' dim');
  const point = (id: string) => ({
    onMouseEnter: () => setPointed(id),
    onMouseLeave: () => setPointed(null),
  });
  const focus = (id: string) => ({
    tabIndex: 0,
    onFocus: () => setPointed(id),
    onBlur: () => setPointed(null),
  });
  const answersLast =
    model.statements.length > 1 && model.answers === model.statements[model.statements.length - 1]!.id;
  const looped = new Set(model.edges.filter((e) => e.kind === 'loop').map((e) => e.to));

  const statement = (s: WfStatement) => (
    <li
      key={s.id}
      className={`qf-box wf-box ${s.writes ? (KIND[s.writes] ?? 'wf-other') : 'wf-read'}`}
      aria-label={`${model.transaction ? 'Step' : 'Statement'} ${s.n}${s.name ? ': ' + s.name : ''}`}
      {...focus(s.id)}
    >
      <div className="wf-head" {...point(s.id)}>
        {model.statements.length > 1 && <span className="wf-n">{s.n}</span>}
        <span className="wf-verb">{s.writes ? (VERB[s.writes] ?? s.writes) : 'READ'}</span>
        {(s.table || s.reads.length > 0) && (
          <span className="qf-name">{breakable(s.table ?? s.reads.join(', '))}</span>
        )}
        {s.name && s.name !== (s.table ?? s.reads.join(', ')) && (
          <div className="qf-sub">
            {s.cte ? 'WITH' : 'step'} <span className="mono">{s.name}</span>
          </div>
        )}
        {s.forEach && (
          <div className="qf-sub">
            once for each of <span className="mono">{s.forEach.list}</span>, as{' '}
            <span className="mono">{s.forEach.as}</span>
          </div>
        )}
        {s.table && s.reads.length > 0 && (
          <div className="qf-sub">
            reads <span className="mono">{s.reads.join(', ')}</span>
          </div>
        )}
        {s.notes.map((n) => (
          <div key={n} className="qf-sub">
            {n}
          </div>
        ))}
        {s.error && <div className="qf-sub">{s.error}</div>}
        {s.everyRow && <div className="wf-warn">It has no condition: it changes every row.</div>}
      </div>
      {s.rows.length > 0 && (
        <ul className="wf-rows" aria-label="What goes in">
          {s.rows.map((r) => (
            <li
              key={r.id}
              data-wf={r.id}
              className={
                'wf-row' +
                (r.kind === 'set' ? '' : ' clause') +
                (looped.has(r.id) ? ' linked' : '') +
                state(r.id)
              }
              {...point(r.id)}
            >
              {r.kind === 'set' ? (
                <span>{breakable(r.label)}</span>
              ) : (
                <span className="qf-clause">{r.label}</span>
              )}
              <span className="wf-value">{r.value}</span>
            </li>
          ))}
        </ul>
      )}
      {s.gives.length > 0 && (
        <div className="wf-gives">
          <div className="qf-kicker">gives back</div>
          <ul className="wf-rows" aria-label="What it gives back">
            {s.gives.map((g) => (
              <li
                key={g.id}
                data-wf={g.id}
                className={'wf-row' + state(g.id)}
                title={g.expression ?? undefined}
                {...point(g.id)}
              >
                <span>{g.name === '*' ? 'every column' : breakable(g.name)}</span>
                {g.expression && <span className="wf-value">= {g.expression}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );

  return (
    <>
      <div className={'wf' + (lit ? ' pointing' : '')} ref={wrap}>
        <div className="wf-cols">
          <section className="qf-lane wf-in" aria-label="The call sends">
            <div className="qf-lane-h">The call sends</div>
            <div className="qf-lane-body">
              {model.inputs.map((input) => (
                <div
                  key={input.id}
                  className="qf-box wf-box fg-c-ways"
                  aria-label={input.list ? `List ${input.list}` : 'Values'}
                  {...focus(input.id)}
                >
                  {input.list && (
                    <div className="wf-head" {...point(input.id)}>
                      <span className="qf-name">{breakable(input.list)}</span>
                      <div className="qf-sub">{input.hint}, each with</div>
                    </div>
                  )}
                  <ul className="wf-rows">
                    {input.fields.map((f) => (
                      <li key={f.id} data-wf={f.id} className={'wf-row' + state(f.id)} {...point(f.id)}>
                        <span>{breakable(f.name)}</span>
                        <span className="wf-opt">
                          {f.type ?? ''}
                          {f.claim ? ` from claim ${f.claim}` : f.required ? '' : ' optional'}
                          {f.used ? '' : ' - not used'}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
              {!model.inputs.length && <div className="hint">Nothing: it takes no parameters.</div>}
            </div>
          </section>
          <section
            className="qf-lane wf-statements"
            aria-label={model.transaction ? 'Steps, in one transaction' : 'The statement'}
          >
            <div className="qf-lane-h">{model.transaction ? 'Steps, in order' : 'The statement'}</div>
            <div className={model.transaction ? 'wf-tx' : 'wf-alone'}>
              {model.transaction && (
                <div className="wf-tx-h">One transaction: every step is kept, or none is</div>
              )}
              <ol className="qf-lane-body wf-rows">{model.statements.map(statement)}</ol>
            </div>
          </section>
          {reach ? (
            <section className="qf-lane wf-out" aria-label="Who can call it">
              <div className="qf-lane-h">Who can call it</div>
              <div className="qf-lane-body">
                {keys.map((k) => (
                  <span key={k.name} className="qf-pill">
                    <AccessPill entry={k} />
                  </span>
                ))}
                {roles.map((r) => (
                  <span key={r.name} className="qf-pill">
                    <AccessPill entry={r} role />
                  </span>
                ))}
                {!keys.length && !roles.length ? (
                  <div className="hint">Only administrators can run it.</div>
                ) : omitted > 0 ? (
                  <div className="hint">{`+${omitted} more — see above`}</div>
                ) : null}
              </div>
            </section>
          ) : (
            <section
              className={'qf-lane wf-out' + (answersLast ? ' last' : '')}
              aria-label="The call gets back"
            >
              <div className="qf-lane-h">The call gets back</div>
              <div className="qf-lane-body">
                {model.outputs.length ? (
                  <div className="qf-box wf-box fg-c-api">
                    <ul className="wf-rows">
                      {model.outputs.map((o) => (
                        <li key={o.id} data-wf={o.id} className={'wf-row' + state(o.id)} {...point(o.id)}>
                          <span>{breakable(o.name)}</span>
                          {o.type && <span className="wf-opt">{o.type}</span>}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <div className="hint">
                    No rows: an empty list, <span className="mono">[]</span>
                  </div>
                )}
              </div>
            </section>
          )}
        </div>
        <svg
          className="qf-lines"
          width={box.w}
          height={box.h}
          viewBox={`0 0 ${box.w} ${box.h}`}
          aria-hidden="true"
        >
          {lines.map((l) => {
            const on = pointed && lit && lit.has(l.from) && lit.has(l.to);
            return (
              <path
                key={l.from + '>' + l.to}
                d={l.d}
                className={'qf-line wf-' + l.kind + (on ? ' on' : lit ? ' dim' : '')}
              />
            );
          })}
        </svg>
      </div>
      <div className="hint qf-summary">{summary(model)} - point at a row to follow its value</div>
    </>
  );
}
