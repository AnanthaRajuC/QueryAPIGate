"""The MCP server as the Management API presents it (/api/v1/mcp/status, /mcp/server, /mcp/tools - BACKLOG #72 - and
the tools one key or role is listed, /api-keys/<name>/mcp-tools and /roles/<name>/mcp-tools).

`queryapigate mcp` is a separate process, so this module never talks MCP to it: status() is a plain TCP connect to
its configured port, run only when asked (never alongside a settings load), and tools() computes what `tools/list`
returns in-process, with the same function the MCP server itself calls - so it works whether or not that process is
running. server() is its settings, never a secret: where it listens, how agents sign in, its row cap.
"""
import http.client
import json
import socket

from .. import apikeys, config, mcp_server, scope
from . import access


def status():
    """Whether something accepts connections on the MCP port here - and, when it is `queryapigate mcp`, the version
    its /health says (null for anything else on that port)."""
    port = config.mcp_port()
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=1.5):
            pass
    except OSError:
        return {'reachable': False, 'port': port, 'version': None}
    return {'reachable': True, 'port': port, 'version': _version_on(port)}


def _version_on(port):
    """What /health on `port` names as its version, if it answers as `queryapigate mcp` does; else None. Straight to
    127.0.0.1 - never through a proxy the environment names."""
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=1.5)
    try:
        connection.request('GET', '/health')
        response = connection.getresponse()
        body = json.loads(response.read(4096)) if response.status == 200 else None
    except (OSError, ValueError, http.client.HTTPException):
        return None
    finally:
        connection.close()
    version = body.get('version') if isinstance(body, dict) and body.get('status') == 'ok' else None
    return version if isinstance(version, str) else None


def server():
    """How the MCP server is set up: its port and public URL, how agents authenticate (an API key always; with
    QUERYAPIGATE_MCP_RESOURCE_URL and _AUTH_SERVER set, an OAuth token from that issuer too), the row cap on a result
    and whether agents can write at all - what a client needs to connect, and what the Console shows above the tabs."""
    oauth = config.mcp_oauth_enabled()
    return {
        'port': config.mcp_port(),
        'resource_url': config.mcp_resource_url(),
        'oauth': oauth,
        'auth_server': config.mcp_auth_server() if oauth else None,
        'scope': config.mcp_scope() if oauth else None,
        'role': config.mcp_role() if oauth else None,
        'role_claim': config.mcp_role_claim() if oauth else None,
        'workspace_claim': config.mcp_workspace_claim() if oauth else None,
        'max_rows': config.mcp_max_rows(),
        'writes': config.allow_writes(),
    }


def tools(permission=None):
    """What `tools/list` returns to `permission` - an unrestricted caller in this workspace unless given - each tool
    with its parameters, its result's columns (when known) and whether it writes."""
    permission = permission or apikeys.OPEN._replace(workspace=scope.current())
    listed = mcp_server.list_tools_for(permission)
    queries = {tool: name for tool, name, *_ in mcp_server._saved_query_tools()}  # read once, not per tool
    return [_tool(t, queries.get(t['name'])) for t in listed]


def tools_for_key(name):
    """The tools an agent using API key `name` is listed - by its grants, whatever its state (inactive, expired or
    limited to some addresses, it is refused before listing)."""
    return tools(apikeys.permission_from_grants(name, access.load_key(name)))


def tools_for_role(name):
    """The tools an agent signed in with role `name` (QUERYAPIGATE_MCP_ROLE, or the role claim) is listed."""
    return tools(apikeys.permission_from_grants(name, access.load_role(name)))


def _type(schema):
    """A JSON Schema's type in a word or two: 'integer', 'string (date)', 'number or string'."""
    kinds = schema.get('type')
    names = [k for k in (kinds if isinstance(kinds, list) else [kinds]) if k and k != 'null']
    text = ' or '.join(names) or ('one of a list' if 'enum' in schema else 'any')
    return f"{text} ({schema['format']})" if schema.get('format') else text


def _tool(t, query):
    built_in = t['name'] in mcp_server.RESERVED_TOOL_NAMES
    schema = t['inputSchema']
    properties, required = schema.get('properties', {}), set(schema.get('required', []))
    row = (((t.get('outputSchema') or {}).get('properties') or {}).get('rows') or {}).get('items') or {}
    return {
        'name': t['name'],
        'description': t['description'],
        'kind': 'ad-hoc' if built_in else 'saved query',
        'query': None if built_in else query,
        'params': sorted(properties.keys()),
        'parameters': [{'name': n, 'type': _type(p), 'required': n in required, 'description': p.get('description')}
                       for n, p in properties.items()],
        'columns': [{'name': n, 'type': _type(c), 'description': c.get('description')}
                    for n, c in (row.get('properties') or {}).items()],
        'read_only': t['readOnlyHint'],
        'destructive': bool(t.get('destructiveHint')),
        'approval': mcp_server.APPROVAL_ARGUMENT in properties and not t['readOnlyHint'],
    }
