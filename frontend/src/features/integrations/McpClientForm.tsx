import { useState } from 'react';
import { Link } from 'react-router';

import { Field, copyText, useFeedback } from '@/app/feedback';
import { CopyIcon } from '@/components/icons';

import type { Action } from './catalog';
import { mcpSnippet } from './mcpSnippet';

type Client = Extract<Action, { type: 'mcp' }>['client'];

/** How to point an AI client at the MCP server: what to paste into it, for the URL given. */
export function McpClientForm({ client, port }: { client: Client; port: string }) {
  const { closeDrawer, toast } = useFeedback();
  const [url, setUrl] = useState(`http://${window.location.hostname || 'localhost'}:${port}/mcp`);
  const { where, text } = mcpSnippet(client, url.trim());
  return (
    <form className="form" noValidate onSubmit={(e) => e.preventDefault()}>
      <p className="d-desc">
        Run the MCP server beside this one (<code>queryapigate mcp</code>), and give the agent an API key of
        its own, with only what it should reach.
      </p>
      <Field id="ig-mcp-url" label="The MCP server’s URL" hint="As the AI client reaches it.">
        <input
          id="ig-mcp-url"
          autoComplete="off"
          spellCheck={false}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
      </Field>
      <div className="field">
        <span className="ig-label">{where}</span>
        <pre className="curlbox" aria-label="MCP client configuration">
          {text}
        </pre>
      </div>
      <div className="form-actions">
        <Link className="btn ghost" to="/mcp?tab=reachability" onClick={closeDrawer}>
          Check the server
        </Link>
        <Link className="btn ghost" to="/api-keys/new" onClick={closeDrawer}>
          New API key
        </Link>
        <button type="button" className="btn primary" onClick={() => copyText(text + '\n', toast)}>
          <CopyIcon /> Copy
        </button>
      </div>
    </form>
  );
}
