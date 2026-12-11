import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';

import { useCan } from '@/app/data';
import { Field } from '@/app/feedback';

import type { Action } from './catalog';
import { Card, Choice, Snippet } from './ConnectApp';
import { mcpSnippet } from './mcpSnippet';

// Integrations > AI agents: how an AI client reaches the MCP server - what to paste into it, for the URL it reaches
// the server by. A client card's Connect picks it here (?client=), rather than opening a drawer of its own.

type Client = Extract<Action, { type: 'mcp' }>['client'];

const MCP_CLIENTS: readonly { id: Client; label: string }[] = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'vscode', label: 'VS Code' },
  { id: 'other', label: 'Other' },
];

export function AgentConnect({ port }: { port: string }) {
  const can = useCan();
  const [params, setParams] = useSearchParams();
  const asked = params.get('client');
  const client = MCP_CLIENTS.find((c) => c.id === asked)?.id ?? 'claude';
  // the server's own address, at the MCP server's port - which follows the settings as they load, until you type
  const [typed, setTyped] = useState<string | null>(null);
  const url = typed ?? `${window.location.protocol}//${window.location.hostname || 'localhost'}:${port}/mcp`;
  const { where, text } = mcpSnippet(client, url.trim());
  return (
    <div className="ca agent-connect" id="agent-connect">
      <Card
        title="Connect an AI agent"
        logo="modelcontextprotocol"
        line={
          <>
            Your queries as tools, from <code>queryapigate mcp</code> running beside this server. Give the
            agent an API key of its own, with only what it should reach. {where}:
          </>
        }
        choice={
          <Choice
            label="AI client"
            options={MCP_CLIENTS}
            value={client}
            onChange={(id) => setParams({ client: id }, { replace: true })}
          />
        }
      >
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
      </Card>
    </div>
  );
}
