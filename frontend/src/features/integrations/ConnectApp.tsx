import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';

import { useAllQueries, useCan } from '@/app/data';
import { Field, Loading, copyText, useFeedback } from '@/app/feedback';
import { CopyIcon } from '@/components/icons';
import { useQueryDetail } from '@/features/repository/api';

import {
  LANGUAGES,
  callTo,
  curlSnippet,
  languageSnippet,
  openApiSnippet,
  parquetSnippet,
  prometheusSnippet,
  type Language,
} from './callSnippet';
import { REPO, SUPERSET_DOC } from './catalog';
import { Logo } from './Logo';

// Integrations > Connect an app: how an application, Postman, Superset or Prometheus reaches this server - what to paste, for its
// address and one of its published queries. An AI agent's is on the AI agents tab (AgentConnect), with the clients.
// The other tabs are the other way round: what this server reaches.

interface Setting {
  env: string | null;
  value: string;
  source: string;
}

export function ConnectApp({ settings }: { settings: Setting[] }) {
  const can = useCan();
  const queries = useAllQueries();
  const [params, setParams] = useSearchParams();
  const [typed, setTyped] = useState(window.location.origin);
  const [language, setLanguage] = useState<Language>('python');

  const published = (queries.data ?? [])
    .filter((q) => q.published_version !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
  // the one asked for, or the one run last: the likeliest to be what an app wants
  const recent = [...published].sort((a, b) => (b.last_used_at ?? '').localeCompare(a.last_used_at ?? ''))[0];
  const name = (published.find((q) => q.name === params.get('query')) ?? recent)?.name;
  const detail = useQueryDetail(name);

  const base = parseBase(typed);
  const address = base ? typed.trim().replace(/\/+$/, '') : window.location.origin;
  const url = base ?? new URL(window.location.origin);
  const setting = (env: string) => settings.find((s) => s.env === env);
  const token = setting('QUERYAPIGATE_METRICS_TOKEN');
  const hasToken = token !== undefined && token.source !== 'default';

  const query = detail.data?.data;
  const version = query?.versions.find((v) => v.version === query.published_version);
  const call = query && version ? callTo(address, query, version) : null;
  const lang = LANGUAGES.find((l) => l.id === language)!;

  return (
    <div className="ca">
      <section className="ca-top" aria-label="Server and query">
        <Field
          id="ca-base"
          label="Server address"
          hint={base ? 'As your app reaches it.' : 'An address such as https://api.example.com.'}
        >
          <div className="ca-copy-field">
            <input
              id="ca-base"
              className="mono"
              autoComplete="off"
              spellCheck={false}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
            <CopyButton what="Server address" text={address} />
          </div>
        </Field>
        {published.length > 0 && (
          <Field id="ca-query" label="Query" hint="The published query the examples call.">
            <select
              id="ca-query"
              value={name}
              onChange={(e) => setParams({ query: e.target.value }, { replace: true })}
            >
              {published.map((q) => (
                <option key={q.name}>{q.name}</option>
              ))}
            </select>
          </Field>
        )}
      </section>
      <p className="ig-line">
        Replace <code>YOUR_API_KEY</code> with a key that may run the query.
        {can('access.write') && (
          <>
            {' '}
            A key is shown once, when it’s made: <Link to="/api-keys/new">make one for your app</Link>.
          </>
        )}
        {can('observe') && (
          <>
            {' '}
            For an AI agent, see <Link to="/integrations/agents">AI agents</Link>.
          </>
        )}
        {call && call.toFill.length > 0 && (
          <>
            {' '}
            Fill in{' '}
            {call.toFill.map((x, i) => (
              <span key={x}>
                {i > 0 && ', '}
                <code>{x}</code>
              </span>
            ))}{' '}
            too.
          </>
        )}
      </p>
      <div className="ca-grid">
        <div className="ca-col">
          {queries.isPending || (name && detail.isPending) ? (
            <Loading text="Loading your queries…" />
          ) : call ? (
            <>
              <Card title="Terminal" logo="gnubash" line="Try it from here first.">
                <Snippet what="curl command" text={curlSnippet(call)} />
              </Card>
              <Card
                title="Your app"
                logo={lang.logo}
                line={lang.run}
                choice={
                  <Choice label="Language" options={LANGUAGES} value={language} onChange={setLanguage} />
                }
              >
                <Snippet what={`${lang.label} code`} text={languageSnippet(language, call)} />
              </Card>
            </>
          ) : (
            <div className="empty">
              <strong>{name ? 'That query couldn’t be read' : 'No published query yet'}</strong>
              {!name && <span>Publish one, and what to paste into your app appears here.</span>}
              {!name && can('queries.write') && (
                <Link className="btn primary" to="/designer">
                  Write a query
                </Link>
              )}
            </div>
          )}
        </div>
        <div className="ca-col">
          <Card
            title="Postman and typed clients"
            logo="openapiinitiative"
            line="Import openapi.json into Postman or Insomnia, or make types from it: it describes every query the key may run."
          >
            <Snippet what="OpenAPI commands" text={openApiSnippet(address)} />
          </Card>
          <Card
            id="superset"
            title="Apache Superset"
            logo="apachesuperset"
            line={
              <>
                Superset reads a saved query through DuckDB, as a dataset for charts, dashboards and reports.{' '}
                <a href={`${REPO}/${SUPERSET_DOC}`} target="_blank" rel="noreferrer">
                  Set up Superset with the guide
                </a>{' '}
                first: that gives it the key, and keeps DuckDB from reading anything else.
              </>
            }
          >
            {!call ? null : version!.steps || call.method === 'POST' ? (
              <p className="ig-line">This query writes or runs steps. Pick one that only reads.</p>
            ) : (
              <Snippet what="Superset dataset" text={parquetSnippet(call)} />
            )}
          </Card>
          {token && (
            <Card
              title="Prometheus"
              logo="prometheus"
              line={
                hasToken ? (
                  'In prometheus.yml. The file holds the same token as QUERYAPIGATE_METRICS_TOKEN.'
                ) : (
                  <>
                    In prometheus.yml. Without a token, <code>/metrics</code> may answer only this machine:{' '}
                    <Link to="/integrations/monitoring">set one up</Link>.
                  </>
                )
              }
            >
              <Snippet what="Prometheus configuration" text={prometheusSnippet(url, hasToken)} />
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

function parseBase(text: string): URL | null {
  try {
    const url = new URL(text.trim());
    return /^https?:$/.test(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

function Card({
  id,
  title,
  logo,
  line,
  choice,
  children,
}: {
  /** What a link to it names: /integrations/app#superset. */
  id?: string;
  title: string;
  logo: string;
  line: ReactNode;
  choice?: ReactNode;
  children: ReactNode;
}) {
  const { hash } = useLocation();
  const asked = id !== undefined && hash === `#${id}`;
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (asked) card.current?.scrollIntoView?.({ block: 'center' });
  }, [asked]);
  return (
    <article id={id} ref={card} className={asked ? 'ca-card asked' : 'ca-card'} aria-label={title}>
      <div className="ig-head">
        <Logo name={title} logo={logo} />
        <h3>{title}</h3>
        {choice}
      </div>
      <p>{line}</p>
      {children}
    </article>
  );
}

function Choice<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { id: T; label: string }[];
  value: T;
  onChange: (id: T) => void;
}) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          className={o.id === value ? 'on' : undefined}
          aria-pressed={o.id === value}
          onClick={() => onChange(o.id)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Snippet({ what, text }: { what: string; text: string }) {
  return (
    <div className="ca-snippet">
      <pre className="curlbox" aria-label={what}>
        {text}
      </pre>
      <CopyButton what={what} text={text + '\n'} />
    </div>
  );
}

function CopyButton({ what, text }: { what: string; text: string }) {
  const { toast } = useFeedback();
  return (
    <button
      type="button"
      className="btn sm ca-copy"
      title="Copy"
      aria-label={`Copy: ${what}`}
      onClick={() => copyText(text, toast)}
    >
      <CopyIcon />
    </button>
  );
}
