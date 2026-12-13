import { useState } from 'react';
import { Link } from 'react-router';

import { copyText, useFeedback } from '@/app/feedback';
import { useCan } from '@/app/data';

import { CLIENTS, mcpUrl, snippet, type Client, type McpServer } from './mcpApi';

// The MCP server's Connect tab: four steps from nothing to an agent calling tools - run the process, give the agent an
// identity (a scoped API key, or sign-in through the identity provider when OAuth is on), add the server to a client,
// and check what it lists. The URL and the way in come from the server's own settings (/api/v1/mcp/server).

export function McpConnect({ server }: { server: McpServer | undefined }) {
  const { toast } = useFeedback();
  const can = useCan();
  const [client, setClient] = useState<Client>('claude-code');
  // until one is picked: sign-in where OAuth is on (the server's settings may load after this renders)
  const [auth, setAuth] = useState<'key' | 'oauth' | null>(null);
  const url = mcpUrl(server);
  const oauth = (auth ?? (server?.oauth ? 'oauth' : 'key')) === 'oauth';
  const text = snippet(client, url, oauth);
  const chosen = CLIENTS.find((c) => c.id === client)!;

  return (
    <section
      className="mcp-tab mcp-connect"
      id="mcp-connect"
      role="tabpanel"
      aria-labelledby="mcp-tab-connect"
    >
      <p className="mcp-intro">
        Any MCP client that speaks Streamable HTTP. Clients change how they add a remote server between
        versions: if a step below doesn&apos;t match yours, its own docs say where the URL and header go.
      </p>
      <ol className="mcp-steps">
        <li>
          <h4>Run the MCP server</h4>
          <p>
            <code>queryapigate mcp</code> - beside the server that serves this Console, with the same
            settings. It listens on port <b>{server?.port ?? '…'}</b>
            {server?.resource_url ? (
              <>
                , reached at <code>{server.resource_url}</code>
              </>
            ) : null}
            .
          </p>
        </li>
        <li>
          <h4>Give the agent its own identity</h4>
          <div className="seg" role="group" aria-label="How the agent signs in">
            <button
              type="button"
              aria-pressed={!oauth}
              className={!oauth ? 'on' : undefined}
              onClick={() => setAuth('key')}
            >
              An API key
            </button>
            <button
              type="button"
              aria-pressed={oauth}
              className={oauth ? 'on' : undefined}
              disabled={!server?.oauth}
              title={
                server?.oauth
                  ? undefined
                  : 'Off: set QUERYAPIGATE_MCP_RESOURCE_URL and QUERYAPIGATE_MCP_AUTH_SERVER'
              }
              onClick={() => setAuth('oauth')}
            >
              Sign in (OAuth)
            </button>
          </div>
          {oauth ? (
            <p>
              The client signs its user in at <code>{server?.auth_server}</code>, asking for the{' '}
              <code>{server?.scope}</code> scope; the agent then acts as that user, with the grants of{' '}
              {server?.role_claim ? (
                <>
                  the role their <code>{server.role_claim}</code> claim names
                  {server.role ? (
                    <>
                      , else role <b>{server.role}</b>
                    </>
                  ) : null}
                </>
              ) : server?.role ? (
                <>
                  role <b>{server.role}</b>
                </>
              ) : (
                'no role yet - set QUERYAPIGATE_MCP_ROLE'
              )}
              .
            </p>
          ) : (
            <p>
              A key of its own, granted only the collections it needs - one agent, one key, so its calls are
              its own in Agents and it can be revoked alone.{' '}
              {can('access.write') && <Link to="/api-keys/new">New API key</Link>}
              {can('access.write') && can('access.read') ? ' · ' : null}
              {can('access.read') && <Link to="/mcp?tab=tools">See what a key&apos;s agent gets</Link>}
            </p>
          )}
        </li>
        <li>
          <h4>Add it to the client</h4>
          <div className="seg" role="group" aria-label="Client">
            {CLIENTS.map((c) => (
              <button
                key={c.id}
                type="button"
                aria-pressed={client === c.id}
                className={client === c.id ? 'on' : undefined}
                onClick={() => setClient(c.id)}
              >
                {c.label}
              </button>
            ))}
          </div>
          <p>{chosen.where}</p>
          <div className="mcp-snippet">
            <pre className="curlbox" aria-label={`${chosen.label} configuration`}>
              {text}
            </pre>
            <button type="button" className="btn sm" onClick={() => copyText(text, toast)}>
              Copy
            </button>
          </div>
          {!oauth && (
            <p className="dim">
              Put the key&apos;s secret where it says - it is shown once, when the key is made or rotated, and
              never here.
            </p>
          )}
        </li>
        <li>
          <h4>Check it</h4>
          <p>
            Ask the agent what tools it has: it should name the ones <b>Tools</b> lists for its key or role.
            Its calls then show in the Overview and in <Link to="/agents">Agents</Link>.
          </p>
        </li>
      </ol>
    </section>
  );
}
