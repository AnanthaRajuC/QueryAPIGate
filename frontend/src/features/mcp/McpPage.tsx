import { useMutation } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';

import { api, unwrap } from '@/api/client';
import { useCan, useHealth } from '@/app/data';
import { copyText, useFeedback } from '@/app/feedback';

import { McpConnect } from './McpConnect';
import { McpOverview } from './McpOverview';
import { McpTools } from './McpTools';
import { mcpUrl, useMcpServer, useMcpTools } from './mcpApi';

// The MCP server screen: your saved queries, exposed as tools an AI agent can call over MCP (ADR 0006). Above the tabs,
// the server as a strip of facts - where clients reach it, whether `queryapigate mcp` answers (checked only when asked,
// with its version), how agents sign in, the row cap and whether tools can write. Three tabs: an overview
// (McpOverview - agents' calls over a window, the tools by collection, what's off MCP, who calls each tool), the tools
// (McpTools - any caller's, or one key's or role's, each opening to its arguments and result) and how to connect a
// client (McpConnect). The tab is in the URL (?tab=), so a link can open one; the overview opens first.
// The MCP server's own settings (QUERYAPIGATE_MCP_*) are set where the server starts; Settings → MCP server shows them.
// GET /api/v1/mcp/tools, /status and /server need the `observe` capability, like Agents and the audit log.

type TabId = 'overview' | 'tools' | 'connect';
const TABS: TabId[] = ['overview', 'tools', 'connect'];

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="mcp-fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function McpPage() {
  const [params, setParams] = useSearchParams();
  const asked = params.get('tab') as TabId | null;
  const tab: TabId = asked && TABS.includes(asked) ? asked : 'overview';
  const { toast } = useFeedback();
  const can = useCan();
  const server = useMcpServer();
  const tools = useMcpTools();
  const consoleVersion = useHealth().data?.version;
  const check = useMutation({
    mutationFn: async () => unwrap(await api.GET('/api/v1/mcp/status')),
  });
  const status = check.data;
  const s = server.data;
  const url = mcpUrl(s);
  const list = tools.data ?? [];
  const dot = check.isPending
    ? 'checking'
    : !status
      ? 'unknown'
      : status.reachable && status.version
        ? 'ok'
        : 'bad';
  const processText = check.isPending
    ? 'Checking…'
    : !status
      ? 'Not checked yet'
      : !status.reachable
        ? `Not reachable on port ${status.port}`
        : status.version
          ? `Running, v${status.version}`
          : `Something else answers on port ${status.port}`;
  const skew = status?.version && consoleVersion && status.version !== consoleVersion;

  const tabButton = (id: TabId, label: string, extra?: ReactNode) => (
    <button
      type="button"
      role="tab"
      id={'mcp-tab-' + id}
      data-subtab={id}
      aria-selected={tab === id}
      aria-controls={'mcp-' + id}
      className={tab === id ? 'on' : ''}
      onClick={() => setParams(id === 'overview' ? {} : { tab: id }, { replace: true })}
    >
      {label}
      {extra}
    </button>
  );

  return (
    <>
      <div className="page-head">
        <div className="titles">
          <h1>MCP server</h1>
          <span className="sub">
            Your saved queries, as tools an AI agent can call over MCP. Each key sees only its own
            workspace&apos;s tools.
          </span>
        </div>
        <span className="spacer" />
        <button
          type="button"
          className="btn"
          onClick={() => {
            void tools.refetch();
            void server.refetch();
          }}
        >
          Refresh
        </button>
      </div>

      <dl className="mcp-strip" aria-label="The MCP server">
        <Fact label="Clients connect to">
          <code className="mcp-url">{url}</code>
          <button
            type="button"
            className="btn ghost sm"
            aria-label="Copy the MCP server's URL"
            onClick={() => copyText(url, toast)}
          >
            Copy
          </button>
        </Fact>
        <Fact label="The process">
          <span className={'dot ' + dot} />
          <span id="mcp-process" title={skew ? `This Console's server runs v${consoleVersion}` : undefined}>
            {processText}
            {skew ? <span className="mcp-skew"> - the Console runs v{consoleVersion}</span> : null}
          </span>
          <button
            type="button"
            className="btn ghost sm"
            disabled={check.isPending}
            onClick={() => check.mutate()}
            title="Asks its /health on this host - only when you press it"
          >
            Check now
          </button>
        </Fact>
        <Fact label="Agents sign in with">{!s ? '…' : s.oauth ? 'an API key, or OAuth' : 'an API key'}</Fact>
        <Fact label="A result holds">{s ? `up to ${s.max_rows.toLocaleString()} rows` : '…'}</Fact>
        <Fact label="Writes">{!s ? '…' : s.writes ? 'on, for tools marked to write' : 'off'}</Fact>
        {can('settings.read') && (
          <Link className="mcp-strip-link" to="/settings/mcp">
            Settings →
          </Link>
        )}
      </dl>

      <div className="panel mcp-panel">
        <div className="subtabs" role="tablist" aria-label="MCP server">
          {tabButton('overview', 'Overview')}
          {tabButton('tools', 'Tools', tools.data ? <span className="count">{list.length}</span> : null)}
          {tabButton('connect', 'Connect a client')}
        </div>

        {tab === 'overview' && <McpOverview tools={tools.data} toolsPending={tools.isPending} />}
        {tab === 'tools' && <McpTools server={s} />}
        {tab === 'connect' && <McpConnect server={s} />}
      </div>
    </>
  );
}
