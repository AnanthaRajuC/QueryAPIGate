import { useState } from 'react';
import { Link } from 'react-router';

import type { Schemas } from '@/api/client';
import { Field, copyText, useFeedback } from '@/app/feedback';
import { CopyIcon } from '@/components/icons';

import { REPO, envLines, type Action, type Integration } from './catalog';

type Row = Schemas['SettingsSection']['rows'][number];
type Setup = Extract<Action, { type: 'setup' }>;

/** An integration the server reads from its environment at startup: a form that writes the lines to add. What is typed
 * stays in this page - nothing is sent to the server, and a secret isn't asked for. */
export function SetupForm({ item, setup, rows }: { item: Integration; setup: Setup; rows: Row[] }) {
  const { closeDrawer, toast } = useFeedback();
  const [values, setValues] = useState<Record<string, string>>((): Record<string, string> =>
    item.id === 'sso' ? { QUERYAPIGATE_SSO_REDIRECT_URL: `${window.location.origin}/auth/sso/callback` } : {},
  );
  const typed = setup.fields.filter((f) => !f.secretFile);
  const missing = typed.filter((f) => f.required && !values[f.env]?.trim());
  const lines = envLines(setup.fields, values);
  const current = rows.filter((r) => r.source !== 'default' && setup.fields.some((f) => f.env === r.env));
  return (
    <form className="form" noValidate onSubmit={(e) => e.preventDefault()}>
      <p className="d-desc">
        The server reads this from its environment when it starts, so it can’t be switched on from here. Fill
        this in, add the lines to your deployment, then restart the server.
      </p>
      {setup.note && <p className="d-desc ig-warn">{setup.note}</p>}
      {current.length > 0 && (
        <div className="ig-current">
          <strong>Set now</strong>
          {current.map((r) => (
            <div key={r.env}>
              <code>{r.env}</code> {r.value}
            </div>
          ))}
        </div>
      )}
      {typed.map((f, i) => (
        <Field
          key={f.env}
          id={`ig-${f.env}`}
          label={f.label}
          extra={f.required ? null : <span className="dim"> (optional)</span>}
          hint={f.hint}
        >
          <input
            id={`ig-${f.env}`}
            autoComplete="off"
            spellCheck={false}
            autoFocus={i === 0}
            placeholder={f.placeholder}
            value={values[f.env] ?? ''}
            onChange={(e) => setValues({ ...values, [f.env]: e.target.value })}
          />
        </Field>
      ))}
      <div className="field">
        <span className="ig-label">Add to the server’s environment</span>
        <pre className="curlbox" aria-label="Environment lines">
          {lines.join('\n') || 'Fill in the fields above.'}
        </pre>
        <div className="hint">
          {missing.length > 0 && <>Still needed: {missing.map((f) => f.label).join(', ')}. </>}
          {setup.after}
        </div>
      </div>
      <div className="form-actions">
        <a className="btn ghost" href={`${REPO}/${item.doc}`} target="_blank" rel="noreferrer">
          Guide
        </a>
        <Link className="btn ghost" to="/settings" onClick={closeDrawer}>
          All settings
        </Link>
        <button
          type="button"
          className="btn primary"
          disabled={missing.length > 0}
          onClick={() => copyText(lines.join('\n') + '\n', toast)}
        >
          <CopyIcon /> Copy
        </button>
      </div>
    </form>
  );
}
