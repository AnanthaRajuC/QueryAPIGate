import { SqlEditor } from '@/components/SqlEditor';

import { newStep, stepUses, type Returns, type StepDraft, type Use } from './stepsModel';

// The steps of a query with steps (ADR 0040), edited in New API and New version: a card per step - its name, how
// many rows it gives back, the list it runs once per item for, the most rows it may change, its SQL - and under it
// the values it uses, each linked to where it comes from. Every step runs in order in one transaction.

const MAX_STEPS = 16;

/** Where a value comes from, in words - an earlier step's a link to its card. */
export function UseChip({ use, idPrefix }: { use: Use; idPrefix: string }) {
  switch (use.kind) {
    case 'parameter':
      return (
        <span className="tag step-use" title="A parameter the call passes">
          <span className="mono">{use.marker}</span> parameter
        </span>
      );
    case 'step':
      return (
        <a
          className="tag step-use step-link"
          href={`#${idPrefix}${use.step}`}
          title={`The ${use.column} column of step ${use.step}'s row`}
          onClick={(e) => {
            e.preventDefault();
            document.getElementById(`${idPrefix}${use.step}`)?.scrollIntoView({ block: 'nearest' });
          }}
        >
          <span className="mono">{use.marker}</span> ← step {use.step}
        </a>
      );
    case 'item':
      return (
        <span className="tag step-use" title={`The ${use.field} field of each item of ${use.list}`}>
          <span className="mono">{use.marker}</span> ← each item of {use.list}
        </span>
      );
    default:
      return (
        <span className="tag step-use bad" title="Only an earlier step's row, or the item, can be used">
          <span className="mono">{use.marker}</span> no earlier step {use.name}
        </span>
      );
  }
}

export function StepsEditor({
  steps,
  onChange,
  result,
  onResult,
  lists,
  dialect,
  schema,
}: {
  steps: StepDraft[];
  onChange: (steps: StepDraft[]) => void;
  /** The step whose rows answer the call - '' for the last. */
  result: string;
  onResult: (name: string) => void;
  /** The parameters that are lists of objects: what for_each can name. */
  lists: string[];
  dialect?: string;
  schema?: Record<string, string[]>;
}) {
  const uses = stepUses(
    steps.map((s) => ({
      name: s.name.trim(),
      sql: s.sql,
      for_each: s.forEach || null,
      as: s.as.trim() || null,
    })),
  );
  const set = (i: number, change: Partial<StepDraft>) =>
    onChange(steps.map((s, j) => (j === i ? { ...s, ...change } : s)));
  const move = (i: number, by: -1 | 1) => {
    const next = [...steps];
    [next[i], next[i + by]] = [next[i + by]!, next[i]!];
    onChange(next);
  };
  const names = steps.map((s) => s.name.trim()).filter(Boolean);
  return (
    <div className="steps-editor">
      <ol className="query-steps">
        {steps.map((step, i) => {
          const n = i + 1;
          const id = `q-step-${i}`;
          return (
            <li key={step.key} id={`q-step-card-${step.name.trim()}`} aria-label={`Step ${n}`}>
              <div className="step-fields">
                <label>
                  Name
                  <input
                    id={`${id}-name`}
                    value={step.name}
                    autoComplete="off"
                    spellCheck={false}
                    aria-label={`Name of step ${n}`}
                    onChange={(e) => set(i, { name: e.target.value })}
                  />
                </label>
                <label>
                  Returns
                  <select
                    value={step.returns}
                    aria-label={`What step ${n} returns`}
                    onChange={(e) => set(i, { returns: e.target.value as Returns })}
                  >
                    <option value="one">one row</option>
                    <option value="many">any rows</option>
                    <option value="none">no rows</option>
                  </select>
                </label>
                <label>
                  For each
                  <select
                    value={step.forEach}
                    aria-label={`The list step ${n} runs for`}
                    onChange={(e) => set(i, { forEach: e.target.value })}
                  >
                    <option value="">(once)</option>
                    {step.forEach && !lists.includes(step.forEach) ? (
                      <option value={step.forEach}>{step.forEach}</option>
                    ) : null}
                    {lists.map((l) => (
                      <option key={l} value={l}>
                        {l}
                      </option>
                    ))}
                  </select>
                </label>
                {step.forEach ? (
                  <label>
                    Item as
                    <input
                      value={step.as}
                      placeholder={step.forEach}
                      autoComplete="off"
                      spellCheck={false}
                      aria-label={`The item's name in step ${n}`}
                      onChange={(e) => set(i, { as: e.target.value })}
                    />
                  </label>
                ) : null}
                <label>
                  At most rows
                  <input
                    value={step.maxAffectedRows}
                    inputMode="numeric"
                    placeholder="no limit"
                    autoComplete="off"
                    aria-label={`The most rows step ${n} may change`}
                    onChange={(e) => set(i, { maxAffectedRows: e.target.value })}
                  />
                </label>
                <div className="step-moves">
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={i === 0}
                    aria-label={`Move step ${n} up`}
                    onClick={() => move(i, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={i === steps.length - 1}
                    aria-label={`Move step ${n} down`}
                    onClick={() => move(i, 1)}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={steps.length === 1}
                    aria-label={`Remove step ${n}`}
                    onClick={() => onChange(steps.filter((_, j) => j !== i))}
                  >
                    ✕
                  </button>
                </div>
              </div>
              <SqlEditor
                id={`${id}-sql`}
                value={step.sql}
                onChange={(sql) => set(i, { sql })}
                dialect={dialect}
                schema={schema}
                label={`SQL of step ${n}`}
                placeholder={
                  i === 0
                    ? 'INSERT INTO person (name) VALUES (:name) RETURNING id'
                    : `INSERT INTO contact (person_id, kind) VALUES (:${steps[0]?.name.trim() || 'step1'}.id, :item.kind)`
                }
              />
              {uses[i]!.length > 0 && (
                <div className="refs step-uses" aria-label={`What step ${n} uses`}>
                  <span className="hint">Uses:</span>
                  {uses[i]!.map((use) => (
                    <UseChip key={use.marker} use={use} idPrefix="q-step-card-" />
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ol>
      <div className="toolbar">
        <button
          type="button"
          className="btn sm"
          disabled={steps.length >= MAX_STEPS}
          onClick={() => onChange([...steps, newStep(steps)])}
        >
          Add step
        </button>
        <label className="step-result">
          Answers the call with
          <select
            value={result}
            aria-label="The step whose rows answer the call"
            onChange={(e) => onResult(e.target.value)}
          >
            <option value="">the last step&apos;s rows</option>
            {names.map((name) => (
              <option key={name} value={name}>
                {name}&apos;s rows
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="hint">
        Run in order in one transaction: committed only if every step succeeds. A later step uses an earlier
        one&apos;s row as <code>:step.column</code> - that step returns one row - and a for-each step its item
        as <code>:item.field</code>. Up to {MAX_STEPS} steps.
      </p>
    </div>
  );
}
