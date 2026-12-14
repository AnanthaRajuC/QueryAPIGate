import type { KeyboardEvent } from 'react';

import { convert, guessType, PARAM_TYPES, parseParams, shown, typeOf, type ParamType } from './state';

// The bound parameters, under the editor: an input and a type for each :name the query uses, in the order it uses
// them. What they hold is the JSON a run sends (DesignerState.params), so Parameterize, Recent Queries and the JSON
// view all edit the same thing. A name the query no longer uses keeps its value in the JSON, unshown.

export function ParamRow({
  names,
  json,
  picked,
  asJson,
  onRun,
  onChange,
}: {
  /** The :name parameters in the query, in order. */
  names: string[];
  json: string;
  picked: Record<string, ParamType>;
  asJson: boolean;
  onRun: () => void;
  onChange: (patch: {
    params?: string;
    paramTypes?: Record<string, ParamType>;
    paramsAsJson?: boolean;
  }) => void;
}) {
  const values = parseParams(json);
  const runOnCtrlEnter = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      onRun();
    }
  };
  const put = (next: Record<string, unknown>) => onChange({ params: JSON.stringify(next, null, 2) });
  const toggle = (
    <button
      type="button"
      className="btn sm ghost"
      aria-pressed={asJson}
      title={asJson ? 'Show a field for each parameter' : 'Edit the parameters as one JSON object'}
      onClick={() => onChange({ paramsAsJson: !asJson })}
    >
      {asJson ? 'As fields' : 'As JSON'}
    </button>
  );

  return (
    <div className="run-params" id="run-refs" aria-label="Bound parameters" role="group">
      <div className="run-params-head">
        <span className="lbl">Parameters</span>
        {!asJson && names.length === 0 && (
          <span className="hint">None. Write :name in the query to add one.</span>
        )}
        {values === null && (
          <span className="hint err">
            {asJson ? 'The JSON doesn’t parse yet.' : 'The JSON doesn’t parse: fix it as JSON, or clear it.'}
          </span>
        )}
        <span className="spacer" />
        {toggle}
      </div>
      {asJson ? (
        <textarea
          id="run-params"
          aria-label="Bound parameters JSON"
          spellCheck={false}
          placeholder='{"id": 1}'
          value={json}
          onChange={(e) => onChange({ params: e.target.value })}
          onKeyDown={runOnCtrlEnter}
        />
      ) : (
        values !== null &&
        names.length > 0 && (
          <div className="run-param-list">
            {names.map((name) => {
              const type = typeOf(name, values, picked);
              return (
                <div className="run-param" key={name}>
                  <label htmlFor={`run-param-${name}`} className="mono">
                    :{name}
                  </label>
                  <input
                    id={`run-param-${name}`}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={type === 'bool' ? 'true or false' : type === 'str' ? 'text' : '0'}
                    value={shown(values[name])}
                    onKeyDown={runOnCtrlEnter}
                    onChange={(e) => {
                      const text = e.target.value;
                      // until a type is picked, it's the one the value looks like
                      const as = picked[name] ?? guessType(text);
                      const next = { ...values };
                      if (text === '' && !picked[name]) delete next[name];
                      else next[name] = convert(text, as);
                      put(next);
                    }}
                  />
                  <select
                    aria-label={`Type of :${name}`}
                    value={type}
                    onChange={(e) => {
                      const as = e.target.value as ParamType;
                      const next = { ...values };
                      if (name in next) next[name] = convert(shown(next[name]), as);
                      onChange({
                        params: JSON.stringify(next, null, 2),
                        paramTypes: { ...picked, [name]: as },
                      });
                    }}
                  >
                    {PARAM_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>
              );
            })}
          </div>
        )
      )}
    </div>
  );
}
