import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import type { Query, QueryVersion } from './api';
import { useQueryFlow } from './api';
import { QF_MAX, queryFlowModel, related, type QfModel } from './queryFlowModel';
import { AccessPill, type Reach } from './reach';
import { StepsFlow } from './stepsFlow';

// The SQL and Access tabs' "Query flow": what a version's SQL reads and where it goes, left to right - the tables
// (each with the columns read from it), its CTEs, its joins and parameters, the query, and then its result columns
// (SQL tab) or the keys and roles that can call it (Access tab). Boxes are HTML; only the lines are SVG, drawn from
// the boxes' measured positions, again when the panel's size changes. Pointing at a box (or focusing it) lights the
// way its data travels and dims the rest. Best effort: from sqlflow.describe_flow, never the execution path.

const CLAUSE_WORDS: Record<string, string> = {
  SUBQUERY: 'subquery',
  WHERE: 'filters',
  'GROUP BY': 'groups',
  HAVING: 'HAVING',
  WINDOW: 'window',
  UNION: 'UNION',
  DISTINCT: 'DISTINCT',
  'ORDER BY': 'sorts',
  LIMIT: 'LIMIT',
};

export function QueryFlowPanel({ query, v, reach }: { query: Query; v: QueryVersion; reach: Reach | null }) {
  const flow = useQueryFlow(query.name, v.version, v.query_type === 'sql');
  const model = useMemo(
    () => (flow.data && !flow.data.error && !flow.data.steps ? queryFlowModel(flow.data, v) : null),
    [flow.data, v],
  );
  const note = (
    <span className="hint" style={{ marginLeft: 8, fontWeight: 400 }}>
      best effort, detected from this query’s SQL
    </span>
  );
  return (
    <>
      <h4 className="access-h">Query flow {note}</h4>
      <div className="access-box">
        {v.query_type !== 'sql' ? (
          <div className="hint">SQL analysis isn&apos;t available for this query</div>
        ) : flow.isPending ? (
          <div className="hint">Analyzing…</div>
        ) : flow.isError ? (
          <div className="hint">{flow.error.message}</div>
        ) : flow.data.error ? (
          <div className="hint">{flow.data.error}</div>
        ) : flow.data.steps ? (
          <StepsFlow flow={flow.data} v={v} />
        ) : !model ? (
          <div className="hint">No tables detected.</div>
        ) : (
          <QueryFlowDiagram model={model} name={query.name} reach={reach} />
        )}
      </div>
    </>
  );
}

type Line = { d: string; from: string; to: string; param?: boolean };

function QueryFlowDiagram({ model, name, reach }: { model: QfModel; name: string; reach: Reach | null }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [pointed, setPointed] = useState<string | null>(null);
  const keys = reach ? reach.keys.slice(0, QF_MAX.outputs) : [];
  const roles = reach ? reach.roles.slice(0, Math.max(0, QF_MAX.outputs - keys.length)) : [];
  const omitted = reach ? reach.keys.length - keys.length + (reach.roles.length - roles.length) : 0;
  const callers = [...keys.map((k) => 'k:' + k.name), ...roles.map((r) => 'r:' + r.name)];

  useLayoutEffect(() => {
    const root = wrap.current;
    if (!root) return;
    const draw = () => {
      const b = root.getBoundingClientRect();
      const at = (id: string) => root.querySelector<HTMLElement>(`[data-qf="${CSS.escape(id)}"]`);
      const side = (el: HTMLElement, right: boolean) => {
        const a = el.getBoundingClientRect();
        return { x: (right ? a.right : a.left) - b.left + root.scrollLeft, y: a.top - b.top + a.height / 2 };
      };
      const edges = [...model.edges, ...callers.map((c) => ({ from: 'q', to: c, param: false }))];
      const out: Line[] = [];
      edges.forEach((e) => {
        const from = at(e.from);
        const to = at(e.to);
        if (!from || !to) return;
        const p1 = side(from, true);
        const p2 = side(to, false);
        const mx = (p1.x + p2.x) / 2;
        out.push({
          d: `M ${p1.x} ${p1.y} C ${mx} ${p1.y}, ${mx} ${p2.y}, ${p2.x} ${p2.y}`,
          from: e.from,
          to: e.to,
          param: e.param,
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
  }, [model, callers.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps

  const lit = pointed ? related(model, pointed) : null;
  const litIds = lit ? new Set([...lit.ids, pointed!]) : null;
  if (litIds && pointed && (pointed.startsWith('k:') || pointed.startsWith('r:'))) litIds.add('q');
  const state = (id: string) => (!litIds ? '' : litIds.has(id) ? ' on' : ' dim');
  const point = (id: string) => ({
    'data-qf': id,
    tabIndex: 0,
    onMouseEnter: () => setPointed(id),
    onMouseLeave: () => setPointed(null),
    onFocus: () => setPointed(id),
    onBlur: () => setPointed(null),
  });
  const columnCount = model.tables.reduce((n, t) => n + t.columns.length, 0);
  const parts = [
    `${model.tables.length + model.moreTables} table${model.tables.length + model.moreTables === 1 ? '' : 's'}`,
    columnCount ? `${columnCount} column${columnCount === 1 ? '' : 's'} read` : '',
    model.ctes.length ? `${model.ctes.length} CTE${model.ctes.length === 1 ? '' : 's'}` : '',
    model.joins.length ? `${model.joins.length} join${model.joins.length === 1 ? '' : 's'}` : '',
    model.params.length ? `${model.params.length} parameter${model.params.length === 1 ? '' : 's'}` : '',
    !reach && model.outputs.length
      ? `${model.outputs.length + model.moreOutputs} result column${model.outputs.length + model.moreOutputs === 1 ? '' : 's'}`
      : '',
  ].filter(Boolean);

  return (
    <>
      <div className={'qf' + (litIds ? ' pointing' : '')} ref={wrap}>
        <div className="qf-cols">
          <Lane title="Tables">
            {model.tables.map((t) => (
              <div
                key={t.id}
                className={'qf-box qf-table fg-c-tables' + state(t.id)}
                aria-label={`Table ${t.name}${t.columns.length ? ', reads ' + t.columns.join(', ') : ''}`}
                {...point(t.id)}
              >
                <div className="qf-name">
                  <span>
                    {t.schema && <span className="qf-schema">{t.schema}.</span>}
                    {breakable(t.name)}
                  </span>
                </div>
                {t.columns.length > 0 && (
                  <div className="qf-chips">
                    {t.columns.slice(0, QF_MAX.chips).map((c) => {
                      const id = `c:${t.name}.${c}`;
                      return (
                        <span
                          key={c}
                          className={'qf-chip' + (lit?.columns.has(`${t.name}.${c}`) ? ' on' : '')}
                          onMouseEnter={(e) => {
                            e.stopPropagation();
                            setPointed(id);
                          }}
                          onMouseLeave={() => setPointed(t.id)}
                        >
                          {c}
                        </span>
                      );
                    })}
                    {t.columns.length > QF_MAX.chips && (
                      <span className="qf-chip more">+{t.columns.length - QF_MAX.chips}</span>
                    )}
                  </div>
                )}
              </div>
            ))}
            {model.moreTables > 0 && <div className="hint">+{model.moreTables} more</div>}
          </Lane>
          {model.ctes.length > 0 && (
            <Lane title="CTEs">
              {model.ctes.map((c) => (
                <div key={c.id} className={'qf-box qf-cte fg-c-db' + state(c.id)} {...point(c.id)}>
                  <div className="qf-kicker">WITH</div>
                  <div className="qf-name">{breakable(c.name)}</div>
                  {c.reads.length > 0 && <div className="qf-sub">reads {c.reads.join(', ')}</div>}
                </div>
              ))}
            </Lane>
          )}
          {(model.joins.length > 0 || model.params.length > 0) && (
            <Lane
              title={
                model.joins.length ? (model.params.length ? 'Joins, parameters' : 'Joins') : 'Parameters'
              }
            >
              {model.joins.map((j) => (
                <div
                  key={j.id}
                  className={'qf-box qf-join fg-c-db' + state(j.id)}
                  aria-label={`${j.type} of ${j.left} and ${j.right}${j.on ? ' on ' + j.on : ''}`}
                  {...point(j.id)}
                >
                  <div className="qf-kicker">{j.type}</div>
                  <div className="qf-name">
                    {j.left} <span className="qf-op">⋈</span> {j.right}
                  </div>
                  <div className="qf-code" title={j.on || undefined}>
                    {j.on ? 'on ' + j.on : 'no condition'}
                  </div>
                </div>
              ))}
              {model.moreJoins > 0 && <div className="hint">+{model.moreJoins} more joins</div>}
              {model.params.map((p) => (
                <div
                  key={p.id}
                  className={'qf-box qf-param fg-c-ways' + state(p.id)}
                  aria-label={`Parameter ${p.name}${p.uses.length ? ': ' + p.uses.map((u) => u.text).join('; ') : ''}`}
                  {...point(p.id)}
                >
                  <div className="qf-name">
                    :{p.name}
                    {p.type && <span className="qf-type">{p.type}</span>}
                    <span className="qf-type">{p.required ? 'required' : 'optional'}</span>
                  </div>
                  {p.uses.length ? (
                    p.uses.map((u) => (
                      <div key={u.clause + u.text} className="qf-code" title={u.text}>
                        <span className="qf-clause">{u.clause}</span> {u.text}
                      </div>
                    ))
                  ) : (
                    <div className="qf-sub">not found in the SQL</div>
                  )}
                </div>
              ))}
            </Lane>
          )}
          <Lane title="The query">
            <div
              className={'qf-box qf-query fg-c-api' + (litIds ? (litIds.has('q') ? ' on' : ' dim') : '')}
              {...point('q')}
            >
              <div className="qf-name">{breakable(name)}</div>
              {model.clauses.length > 0 && (
                <div className="qf-chips">
                  {model.clauses.map((c) => (
                    <span key={c} className="qf-chip clause">
                      {CLAUSE_WORDS[c] ?? c}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </Lane>
          {reach ? (
            <Lane title="Who can call it">
              {keys.map((k) => (
                <span key={k.name} className={'qf-pill' + state('k:' + k.name)} {...point('k:' + k.name)}>
                  <AccessPill entry={k} />
                </span>
              ))}
              {roles.map((r) => (
                <span key={r.name} className={'qf-pill' + state('r:' + r.name)} {...point('r:' + r.name)}>
                  <AccessPill entry={r} role />
                </span>
              ))}
              {!keys.length && !roles.length ? (
                <div className="hint">Only administrators can run it.</div>
              ) : omitted > 0 ? (
                <div className="hint">{`+${omitted} more — see above`}</div>
              ) : null}
            </Lane>
          ) : (
            <Lane title="Result columns">
              {model.outputs.map((o) => (
                <div
                  key={o.id}
                  className={'qf-box qf-output fg-c-api' + state(o.id)}
                  aria-label={`Result column ${o.name}${o.sources.length ? ' from ' + o.sources.join(', ') : ''}${o.expression ? ', computed: ' + o.expression : ''}`}
                  {...point(o.id)}
                >
                  <div className="qf-name">
                    {breakable(o.name)}
                    {o.kind && <span className="qf-type">{o.kind}</span>}
                  </div>
                  <div className="qf-code" title={o.expression ?? o.sources.join(', ')}>
                    {o.expression
                      ? '= ' + o.expression
                      : o.sources.length
                        ? 'from ' + o.sources.join(', ')
                        : 'computed'}
                  </div>
                </div>
              ))}
              {model.moreOutputs > 0 && <div className="hint">+{model.moreOutputs} more</div>}
              {!model.outputs.length && (
                <div className="hint">
                  {model.starOf.length
                    ? `Every column of ${model.starOf.join(', ')} (SELECT *) - describe its result columns to see them`
                    : "Its result columns couldn't be traced"}
                </div>
              )}
            </Lane>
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
            const on = litIds && litIds.has(l.from) && litIds.has(l.to);
            return (
              <path
                key={l.from + '>' + l.to}
                d={l.d}
                className={'qf-line' + (l.param ? ' param' : '') + (on ? ' on' : litIds ? ' dim' : '')}
              />
            );
          })}
        </svg>
      </div>
      <div className="hint qf-summary">{parts.join(' · ')} - point at a box to follow its data</div>
    </>
  );
}

/** A snake_case name that wraps only after an underscore, never mid-word. */
function breakable(name: string) {
  return name.split('_').map((part, i) => (
    <Fragment key={i}>
      {i > 0 && (
        <>
          _<wbr />
        </>
      )}
      {part}
    </Fragment>
  ));
}

function Lane({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="qf-lane" aria-label={title}>
      <div className="qf-lane-h">{title}</div>
      <div className="qf-lane-body">{children}</div>
    </section>
  );
}
