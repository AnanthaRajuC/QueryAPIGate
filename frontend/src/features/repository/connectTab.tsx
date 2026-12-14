import { useState } from 'react';
import { Link } from 'react-router';

import { useCan } from '@/app/data';
import { copyText, useFeedback } from '@/app/feedback';
import { SideTabs } from '@/components/SideTabs';
import {
  callTo,
  curlSnippet,
  LANGUAGES,
  languageSnippet,
  openApiSnippet,
  type Call,
  type Language,
} from '@/features/integrations/callSnippet';
import { Snippet } from '@/features/integrations/ConnectApp';
import { shQuote } from '@/lib/sql';

import { useQueryActions, type Query, type QueryVersion } from './api';
import { PartIcon } from './partIcon';
import { FORMATS } from './queryTabs';
import { itemsLabel } from './paramItems';

// A query's Connect tab, in sections down the left: the endpoint itself - method, URL, parameters, formats, paging and
// the headers it answers with - then the call ready to paste as curl, in Python, JavaScript or Java, as the CLI's
// export command, and the query as an MCP tool.

export type ConnectView = 'endpoint' | 'curl' | 'code' | 'cli' | 'mcp';

const PARTS: { id: ConnectView; label: string; d: string }[] = [
  {
    id: 'endpoint',
    label: 'Endpoint',
    d: 'M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1',
  },
  { id: 'curl', label: 'curl', d: 'M4 17l6-6-6-6M12 19h8' },
  { id: 'code', label: 'Code', d: 'M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 4l-3 16' },
  { id: 'cli', label: 'CLI export', d: 'M12 3v12M7 10l5 5 5-5M4 21h16' },
  { id: 'mcp', label: 'MCP', d: 'M12 8V4H8M4 8h16v12H4zM2 14h2M20 14h2M9 13v2M15 13v2' },
];

/** The call to this version: the published one's as Integrations shows it, another's with ?version=, in `format`. */
function callFor(query: Query, v: QueryVersion, format: string): Call {
  const call = callTo(globalThis.location?.origin ?? 'http://localhost', query, v);
  if (format !== 'json') call.params.push(['format', format]);
  if (v.version !== query.published_version) call.params.push(['version', v.version]);
  return call;
}

export function ConnectTab({
  query,
  v,
  etag,
  view,
}: {
  query: Query;
  v: QueryVersion;
  etag: string | null;
  view?: ConnectView;
}) {
  const [shown, setShown] = useState<ConnectView>(view ?? 'endpoint');
  return (
    <div className="vtabbed qt-tabbed">
      <SideTabs
        label="Connect with"
        prefix="connect"
        tabs={PARTS.map((x) => ({ id: x.id, label: x.label, icon: <PartIcon d={x.d} /> }))}
        active={shown}
        onSelect={setShown}
      />
      <section
        className="access-panel"
        id={`connect-${shown}`}
        role="tabpanel"
        aria-labelledby={`connect-tab-${shown}`}
      >
        {shown === 'endpoint' && <Endpoint query={query} v={v} />}
        {shown === 'curl' && <Curl query={query} v={v} />}
        {shown === 'code' && <Code query={query} v={v} />}
        {shown === 'cli' && <Cli query={query} v={v} />}
        {shown === 'mcp' && <Mcp query={query} v={v} etag={etag} />}
      </section>
    </div>
  );
}

/** The endpoint, described: its method and URL, how to send a key, its parameters, the formats it answers in, how it
 * pages and the headers worth reading - with the OpenAPI document that says the same for a generator. */
function Endpoint({ query, v }: { query: Query; v: QueryVersion }) {
  const { toast } = useFeedback();
  const call = callFor(query, v, 'json');
  const params = v.placeholders.filter((p) => !v.parameters[p]?.from_claim);
  const claimed = v.placeholders.filter((p) => v.parameters[p]?.from_claim);
  const other = v.version !== query.published_version;
  const sample = (p: string) => {
    const rule = v.parameters[p];
    const value = rule?.example ?? rule?.default ?? rule?.enum?.[0];
    return value === undefined || value === null ? '' : JSON.stringify(value);
  };
  const headers = [
    v.keyset?.length && [
      'X-Next-Cursor',
      'the next page’s cursor: send it back as ?cursor= (and a Link, rel="next")',
    ],
    !v.keyset?.length && [
      'X-Page, X-Page-Size, X-Has-More',
      'where this page is, and whether there’s another',
    ],
    v.cache_ttl && ['X-Cache', 'HIT when the answer came from the cache, MISS when the query ran'],
    v.deprecated && [
      'Deprecation, Sunset, Link',
      'it is deprecated: when it stops answering, and what to use instead',
    ],
    (v.rate_limit || v.max_concurrent) && [
      'Retry-After',
      'on a 429: the seconds to wait before calling again',
    ],
    ['X-Request-Id', 'quote it to find the run in History and the logs'],
  ].filter((x): x is [string, string] => Boolean(x));
  return (
    <>
      <h4 className="access-h">Endpoint</h4>
      <div className="get-row" id="connect-endpoint-url">
        <span className="method">{call.method}</span>
        <span className="endpoint" title={call.url}>
          {call.url}
          {other ? `?version=${v.version}` : ''}
        </span>
        <button type="button" className="btn sm" onClick={() => copyText(call.url, toast)}>
          Copy URL
        </button>
      </div>
      {other && (
        <p className="qt-note warn">
          v{v.version} isn’t the published version: a call names it with{' '}
          <span className="mono">?version={v.version}</span>
          {v.status === 'draft' ? ', and only the admin key may run a draft' : ''}.
        </p>
      )}
      <dl className="qt-facts">
        <div>
          <dt>Sign in</dt>
          <dd>
            An API key in <span className="mono">X-API-Key</span>, or a signed-in user’s token in{' '}
            <span className="mono">Authorization: Bearer</span> when the server accepts them.
          </dd>
        </div>
        <div>
          <dt>Formats</dt>
          <dd>
            <span className="mono">?format=</span>{' '}
            {FORMATS.map((f) => (
              <span key={f} className="qt-tag">
                {f}
              </span>
            ))}{' '}
            - JSON unless asked; <span className="mono">?stream=true</span> streams csv, tsv, ndjson and
            parquet whole.
          </dd>
        </div>
        <div>
          <dt>Paging</dt>
          <dd>
            {v.keyset?.length ? (
              <>
                By a cursor, ordered by <span className="mono">{v.keyset.join(', ')}</span>: follow{' '}
                <span className="mono">X-Next-Cursor</span> with <span className="mono">?cursor=</span>; size
                with <span className="mono">?page_size=</span>.
              </>
            ) : (
              <>
                <span className="mono">?page=</span> and <span className="mono">?page_size=</span>.
              </>
            )}
          </dd>
        </div>
      </dl>
      <h4 className="access-h">
        Parameters <span className="count">{params.length}</span>
      </h4>
      {params.length ? (
        <div style={{ overflowX: 'auto' }}>
          <table className="grid" id="connect-params">
            <thead>
              <tr>
                <th>Name</th>
                <th>Type</th>
                <th>Required</th>
                <th>Example</th>
                <th>Description</th>
              </tr>
            </thead>
            <tbody>
              {params.map((p) => {
                const rule = v.parameters[p];
                return (
                  <tr key={p}>
                    <td className="mono">{p}</td>
                    <td className="mono">
                      {rule?.type === 'array'
                        ? `list of ${itemsLabel(rule.items)}`
                        : (rule?.type ?? 'string')}
                      {rule?.enum ? (
                        <div className="dim">one of {rule.enum.map(String).join(', ')}</div>
                      ) : null}
                    </td>
                    <td>{rule?.required === false ? <span className="dim">no</span> : 'yes'}</td>
                    <td className="mono">{sample(p) || <span className="dim">—</span>}</td>
                    <td>{rule?.description || <span className="dim">—</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="dim qt-text">None: call it as it is.</p>
      )}
      {claimed.length > 0 && (
        <p className="dim qt-text">
          Bound from the caller’s token, never sent: <span className="mono">{claimed.join(', ')}</span>.
        </p>
      )}
      <h4 className="access-h">Headers worth reading</h4>
      <dl className="qt-facts" id="connect-headers">
        {headers.map(([k, text]) => (
          <div key={k}>
            <dt className="mono">{k}</dt>
            <dd>{text}</dd>
          </div>
        ))}
      </dl>
      <h4 className="access-h">For a client generator</h4>
      <p className="dim qt-text">
        Every query a key may run, described as OpenAPI - and TypeScript types from it:
      </p>
      <Snippet what="OpenAPI" text={openApiSnippet(globalThis.location?.origin ?? 'http://localhost')} />
    </>
  );
}

/** The format picker the curl and Code sections share. */
function FormatPicker({ format, onChange }: { format: string; onChange: (format: string) => void }) {
  return (
    <label className="qt-inline">
      Format{' '}
      <select value={format} onChange={(e) => onChange(e.target.value)}>
        {FORMATS.map((f) => (
          <option key={f} value={f}>
            {f}
          </option>
        ))}
      </select>
    </label>
  );
}

function ToFill({ call }: { call: Call }) {
  return (
    <p className="dim qt-text">
      Replace <span className="mono">YOUR_API_KEY</span>
      {call.toFill.length ? (
        <>
          {' '}
          and <span className="mono">{call.toFill.join(', ')}</span>
        </>
      ) : null}{' '}
      before running it; the other values are the query’s own examples and defaults.
    </p>
  );
}

function Curl({ query, v }: { query: Query; v: QueryVersion }) {
  const [format, setFormat] = useState('json');
  const call = callFor(query, v, format);
  return (
    <>
      <div className="qt-head">
        <h4 className="access-h">curl</h4>
        <span className="spacer" />
        <FormatPicker format={format} onChange={setFormat} />
      </div>
      <Snippet what="curl command" text={curlSnippet(call)} />
      <ToFill call={call} />
    </>
  );
}

function Code({ query, v }: { query: Query; v: QueryVersion }) {
  const [language, setLanguage] = useState<Language>('python');
  const call = callFor(query, v, 'json');
  const lang = LANGUAGES.find((l) => l.id === language)!;
  return (
    <>
      <div className="qt-head">
        <h4 className="access-h">Code</h4>
        <span className="spacer" />
        <div className="seg" role="group" aria-label="Language">
          {LANGUAGES.map((l) => (
            <button
              key={l.id}
              type="button"
              className={language === l.id ? 'on' : undefined}
              aria-pressed={language === l.id}
              onClick={() => setLanguage(l.id)}
            >
              {l.label}
            </button>
          ))}
        </div>
      </div>
      <Snippet what={`${lang.label} code`} text={languageSnippet(language, call)} />
      <p className="dim qt-text">{lang.run}</p>
      <ToFill call={call} />
      <p className="dim qt-text">
        A whole app’s calls, every query a key reaches, are on{' '}
        <Link to={`/integrations/app?query=${encodeURIComponent(query.name)}`}>Integrations → Your app</Link>.
      </p>
    </>
  );
}

/** `queryapigate export`: the published version to a file, on the server's machine - no server, no key. */
function Cli({ query, v }: { query: Query; v: QueryVersion }) {
  if (v.status !== 'published') {
    return (
      <>
        <h4 className="access-h">CLI export</h4>
        <p className="qt-note">
          `queryapigate export` always runs a saved query’s published version - switch to it to see this
          command.
        </p>
      </>
    );
  }
  const call = callTo('', query, v);
  const lines = [`queryapigate export ${shQuote(query.name)}`];
  call.params
    .filter(([p]) => p !== 'connection_name')
    .forEach(([p, value]) => lines.push(`  --param ${shQuote(`${p}=${[value].flat().join(',')}`)}`));
  const toFill = call.toFill.filter((x) => x !== 'YOUR_CONNECTION_NAME');
  lines.push('  --format csv', `  --out ${shQuote(`/exports/${query.name}_{date}.csv`)}`);
  return (
    <>
      <h4 className="access-h">CLI export</h4>
      <Snippet what="export command" text={lines.join(' \\\n')} />
      <p className="dim qt-text">
        Runs entirely against <code>QUERYAPIGATE_HOME</code> - no server needs to be running, no API key
        needed. <code>{'{date}'}</code> and <code>{'{name}'}</code> in <code>--out</code> are filled in
        automatically.
      </p>
      {toFill.length > 0 && (
        <p className="dim qt-text">
          Replace <span className="mono">{toFill.join(', ')}</span> with real values before running it.
        </p>
      )}
      <p className="dim qt-text">
        See{' '}
        <a
          href="https://github.com/AnanthaRajuC/QueryAPIGate/blob/main/documentation/INSTALLATION_AND_SETUP.md#scheduled-exports-to-a-file"
          target="_blank"
          rel="noopener"
        >
          Scheduled exports to a file
        </a>{' '}
        for scheduling it with cron, systemd or a Kubernetes CronJob - or <Link to="/exports">Exports</Link>{' '}
        to have the server write it to S3, GCS, Azure or a folder on a schedule.
      </p>
    </>
  );
}

/** Whether this query is exposed as an MCP tool (toggled in place, like cache_ttl), and a read-only summary of the tool
 * it becomes - its name, kind (read-only / write with approval / insert) and any agent-write row ceiling. Agent-write
 * settings themselves are part of the version definition, so they change by adding a version. */
function Mcp({ query, v, etag }: { query: Query; v: QueryVersion; etag: string | null }) {
  const { showError, toast } = useFeedback();
  const can = useCan();
  const actions = useQueryActions(query.name);
  const toggle = (next: boolean) =>
    actions.setMcp.mutate(
      { version: v.version, mcp: next, etag },
      {
        onSuccess: () => {
          showError('');
          toast(next ? `'${query.name}' is now an MCP tool` : `'${query.name}' is no longer an MCP tool`);
        },
        onError: (e) => showError((e as Error).message),
      },
    );
  const ceiling = v.max_affected_rows ?? 1;
  const kind =
    v.agent_writes === 'approval'
      ? 'a write tool — each call approved by a person'
      : v.agent_writes === 'insert'
        ? 'an insert tool — a single INSERT, no approval'
        : 'a read-only tool';
  const params = v.placeholders.filter((p) => !v.parameters[p]?.from_claim);
  return (
    <div className="qt-form">
      <h4 className="access-h">
        MCP <span className={v.mcp ? 'qt-state on' : 'qt-state'}>{v.mcp ? 'A tool' : 'Not a tool'}</span>
      </h4>
      <label className="switch">
        <input
          id="mcp-on"
          type="checkbox"
          checked={v.mcp}
          disabled={actions.setMcp.isPending || !can('queries.write')}
          onChange={(e) => toggle(e.target.checked)}
        />
        Expose this query as an MCP tool
        <span className="hint">
          {' '}
          — when off, the query still serves over REST, but AI agents can’t see or call it over MCP.
        </span>
      </label>
      {v.mcp && (
        <dl className="qt-facts" id="mcp-tool">
          <div>
            <dt>Tool</dt>
            <dd>
              <span className="mono">{query.name}</span> — {kind}
              {v.agent_writes ? `, at most ${ceiling} row${ceiling === 1 ? '' : 's'} per write` : ''}.
            </dd>
          </div>
          <div>
            <dt>Arguments</dt>
            <dd>
              {params.length ? (
                params.map((p) => (
                  <span key={p} className="qt-tag mono">
                    {p}
                    {v.parameters[p]?.required === false ? '?' : ''}
                  </span>
                ))
              ) : (
                <span className="dim">none</span>
              )}
            </dd>
          </div>
          {v.description ? (
            <div>
              <dt>Described as</dt>
              <dd>{v.description}</dd>
            </div>
          ) : null}
          {v.mask.length > 0 && (
            <div>
              <dt>Masking</dt>
              <dd>{`Masks ${v.mask.length} column${v.mask.length === 1 ? '' : 's'} in its result — the same for an agent.`}</dd>
            </div>
          )}
        </dl>
      )}
      <p className="dim qt-text">
        Agent-write settings are part of the query definition — change them by adding a version. An agent sees
        the tools its key reaches: connect one from <Link to="/mcp">MCP server</Link>.
      </p>
    </div>
  );
}
