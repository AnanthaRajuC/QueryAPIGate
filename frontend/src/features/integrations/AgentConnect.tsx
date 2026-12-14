import { useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';

import { useCan } from '@/app/data';
import { Field } from '@/app/feedback';
import { ExperimentalTag } from '@/components/Experimental';

import { REPO, type Action, type Integration } from './catalog';
import { Snippet } from './ConnectApp';
import { Logo } from './Logo';
import { mcpSnippet } from './mcpSnippet';

// Integrations > AI agents: the AI clients, and what to paste into the one picked to reach the MCP server - for the URL
// it reaches the server by. The clients are the choice: a tile each, picked here or by a search result's Connect
// (?client=).

type Client = Extract<Action, { type: 'mcp' }>['client'];

/** The client an AI agents entry connects, from its Connect action. */
const clientOf = (item: Integration): Client | undefined =>
  item.actions.find((a): a is Extract<Action, { type: 'mcp' }> => a.type === 'mcp')?.client;

export function AgentConnect({
  port,
  clients,
  connected,
}: {
  port: string;
  /** The AI agents entries that are clients, in order: the first is picked to begin with. */
  clients: Integration[];
  /** What is connected through an entry, as its card shows it. */
  connected: (item: Integration) => ReactNode;
}) {
  const can = useCan();
  const [params, setParams] = useSearchParams();
  const asked = params.get('client');
  const picked = clients.find((i) => clientOf(i) === asked) ?? clients[0]!;
  const client = clientOf(picked) ?? 'other';
  // the server's own address, at the MCP server's port - which follows the settings as they load, until you type
  const [typed, setTyped] = useState<string | null>(null);
  const url = typed ?? `${window.location.protocol}//${window.location.hostname || 'localhost'}:${port}/mcp`;
  const { where, text } = mcpSnippet(client, url.trim());
  const pick = (item: Integration) => setParams({ client: clientOf(item)! }, { replace: true });
  return (
    <section className="panel agent-connect" id="agent-connect" aria-labelledby="agent-connect-title">
      <div className="agent-connect-head">
        <Logo name="MCP" logo="modelcontextprotocol" />
        <div>
          <h2 id="agent-connect-title">Connect an AI agent</h2>
          <p>
            Your queries as tools, from <code>queryapigate mcp</code> running beside this server. Pick the
            client, then paste what it needs - and give the agent an API key of its own, with only what it
            should reach.
          </p>
        </div>
      </div>
      <div className="agent-clients" role="radiogroup" aria-label="AI client">
        {clients.map((item) => {
          const on = item === picked;
          return (
            <article
              key={item.id}
              className={on ? 'ig-card agent-client picked' : 'ig-card agent-client'}
              data-integration={item.id}
              aria-label={item.name}
            >
              <button
                type="button"
                role="radio"
                aria-checked={on}
                className="agent-client-pick"
                onClick={() => pick(item)}
              >
                <span className="ig-head">
                  <Logo name={item.name} logo={item.logo} />
                  <span className="agent-client-name">{item.name}</span>
                  {item.experimental && <ExperimentalTag />}
                </span>
                <span className="agent-client-line">{item.line}</span>
              </button>
              {connected(item)}
              <a
                className="agent-client-guide"
                href={`${REPO}/${item.doc}`}
                target="_blank"
                rel="noreferrer"
                aria-label={`Guide: ${item.name}`}
              >
                Guide
              </a>
            </article>
          );
        })}
      </div>
      <div className="agent-connect-body">
        <Field id="ig-mcp-url" label="The MCP server’s URL" hint="As the AI client reaches it.">
          <input
            id="ig-mcp-url"
            className="mono"
            autoComplete="off"
            spellCheck={false}
            value={url}
            onChange={(e) => setTyped(e.target.value)}
          />
        </Field>
        <span className="ig-label">
          {picked.name}: {where}
        </span>
        <Snippet what="MCP client configuration" text={text} />
        <div className="agent-connect-links">
          <Link className="btn sm ghost" to="/mcp?tab=reachability">
            Check the server
          </Link>
          {can('access.write') && (
            <Link className="btn sm ghost" to="/api-keys/new">
              New API key
            </Link>
          )}
        </div>
      </div>
    </section>
  );
}
