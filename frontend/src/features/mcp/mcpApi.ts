import { useQuery } from '@tanstack/react-query';

import { api, unwrap, type Schemas } from '@/api/client';

// What the MCP server screen reads: its settings (/api/v1/mcp/server), the tools a caller is listed - any caller, or
// one key's or role's (/api-keys/<name>/mcp-tools, /roles/<name>/mcp-tools) - and the snippets that connect a client.

export type McpTool = Schemas['McpToolList']['items'][number];
export type McpServer = Schemas['McpServer'];

/** Whose tools/list the Tools tab shows: '' any caller, `key:<name>` or `role:<name>` - as `?as=` in the URL. */
export type SeeAs = string;

export function seeAsParts(as: SeeAs): { kind: 'key' | 'role'; name: string } | null {
  const m = /^(key|role):(.+)$/.exec(as);
  return m ? { kind: m[1] as 'key' | 'role', name: m[2]! } : null;
}

export function useMcpServer() {
  return useQuery({
    queryKey: ['mcp', 'server'],
    queryFn: async () => unwrap(await api.GET('/api/v1/mcp/server')),
    retry: false,
  });
}

export function useMcpTools(as: SeeAs = '', enabled = true) {
  const who = seeAsParts(as);
  return useQuery({
    queryKey: ['mcp', 'tools', as],
    queryFn: async () => {
      if (who?.kind === 'key')
        return unwrap(
          await api.GET('/api/v1/api-keys/{name}/mcp-tools', { params: { path: { name: who.name } } }),
        ).items;
      if (who?.kind === 'role')
        return unwrap(
          await api.GET('/api/v1/roles/{name}/mcp-tools', { params: { path: { name: who.name } } }),
        ).items;
      return unwrap(await api.GET('/api/v1/mcp/tools')).items;
    },
    enabled,
    retry: false,
  });
}

/** Where a client reaches the MCP server: its public URL when one is set, else this host on the MCP port. */
export function mcpUrl(server: McpServer | undefined, host = window.location.hostname): string {
  if (server?.resource_url) return server.resource_url;
  return `http://${host}:${server?.port ?? 5001}/mcp/`;
}

export const KEY_PLACEHOLDER = '<your API key>';

export type Client = 'claude-code' | 'json' | 'vscode' | 'curl';
export const CLIENTS: { id: Client; label: string; where: string }[] = [
  { id: 'claude-code', label: 'Claude Code', where: 'Run in a terminal:' },
  {
    id: 'json',
    label: 'mcpServers JSON',
    where: 'For clients configured with an mcpServers file (Cursor and others):',
  },
  { id: 'vscode', label: 'VS Code', where: 'In .vscode/mcp.json, or your user MCP configuration:' },
  { id: 'curl', label: 'curl', where: 'Lists the tools this key gets, without an MCP client:' },
];

/** The snippet that adds this server to `client` - with an API key's header, or none when agents sign in with OAuth
 * (the client finds the identity provider from the server's answer). Never a real secret: a placeholder. */
export function snippet(client: Client, url: string, oauth: boolean): string {
  const headers = oauth ? null : { 'X-API-Key': KEY_PLACEHOLDER };
  const json = (value: unknown) => JSON.stringify(value, null, 2);
  switch (client) {
    case 'claude-code':
      return oauth
        ? `claude mcp add --transport http queryapigate ${url}`
        : `claude mcp add --transport http queryapigate ${url} \\\n  --header "X-API-Key: ${KEY_PLACEHOLDER}"`;
    case 'json':
      return json({ mcpServers: { queryapigate: { url, ...(headers ? { headers } : {}) } } });
    case 'vscode':
      return json({ servers: { queryapigate: { type: 'http', url, ...(headers ? { headers } : {}) } } });
    case 'curl':
      return [
        `curl -s ${url} \\`,
        `  -H 'Content-Type: application/json' \\`,
        `  -H 'Accept: application/json, text/event-stream' \\`,
        oauth
          ? `  -H 'Authorization: Bearer <an access token>' \\`
          : `  -H 'X-API-Key: ${KEY_PLACEHOLDER}' \\`,
        `  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
      ].join('\n');
  }
}

/** The windows the Overview counts agents' calls over, in hours. */
export const WINDOWS = [
  { hours: 24, label: '24 hours' },
  { hours: 24 * 7, label: '7 days' },
  { hours: 24 * 30, label: '30 days' },
];
