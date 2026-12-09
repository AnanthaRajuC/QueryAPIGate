import { API_KEY as KEY } from './callSnippet';
import type { Action } from './catalog';

type Client = Extract<Action, { type: 'mcp' }>['client'];

/** What an AI client needs to reach the MCP server at `url`, and where it goes. */
export function mcpSnippet(client: Client, url: string): { where: string; text: string } {
  const json = (value: unknown) => JSON.stringify(value, null, 2);
  switch (client) {
    case 'claude':
      return {
        where: 'Run in a terminal',
        text: `claude mcp add --transport http queryapigate ${url} \\\n  --header "X-API-Key: ${KEY}"`,
      };
    case 'cursor':
      return {
        where: 'In ~/.cursor/mcp.json',
        text: json({ mcpServers: { queryapigate: { url, headers: { 'X-API-Key': KEY } } } }),
      };
    case 'vscode':
      // VS Code asks for the key once, and keeps it out of the file
      return {
        where: 'In .vscode/mcp.json',
        text: json({
          inputs: [
            {
              type: 'promptString',
              id: 'queryapigate-key',
              description: 'QueryAPIGate API key',
              password: true,
            },
          ],
          servers: {
            queryapigate: { type: 'http', url, headers: { 'X-API-Key': '${input:queryapigate-key}' } },
          },
        }),
      };
    default:
      return { where: 'Streamable HTTP', text: `URL     ${url}\nHeader  X-API-Key: ${KEY}` };
  }
}
