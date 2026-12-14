// What each administrator role may do, by area of the Console - for New administrator's "What they can do" tab and
// its summary. It mirrors the server's role definitions (queryapigate/adminroles.py ROLES and SERVER_ONLY): the
// server decides; this only says it ahead of time. A role held through a workspace membership is that role without
// the server-only capabilities (ADR 0023 §3), and acts in that workspace alone.

export type AdminRole = 'owner' | 'admin' | 'developer' | 'auditor';

export const ADMIN_ROLES: { value: AdminRole; label: string; text: string }[] = [
  { value: 'owner', label: 'Owner', text: 'everything, including administrators' },
  { value: 'admin', label: 'Admin', text: 'connections, API keys and roles, queries, cache, settings' },
  { value: 'developer', label: 'Developer', text: 'saved queries and SQL; no keys, no connection changes' },
  { value: 'auditor', label: 'Auditor', text: 'read only - audit log, history, configuration; no SQL' },
];

export const roleName = (role: string | null | undefined) =>
  ADMIN_ROLES.find((r) => r.value === role)?.label ?? role ?? 'None';

/** Roles that run SQL - ad-hoc and saved - on every connection of the workspace (adminroles.py DATA_ROLES). */
export const DATA_ROLES: ReadonlySet<string> = new Set(['owner', 'admin', 'developer']);

type Level = string | null;

/** One area: what each role may do there, or null for nothing. `serverOnly`: only a server-wide role reaches it. */
export interface Area {
  area: string;
  serverOnly?: boolean;
  owner: Level;
  admin: Level;
  developer: Level;
  auditor: Level;
}

export const AREAS: Area[] = [
  {
    area: 'Run SQL',
    owner: 'Every connection',
    admin: 'Every connection',
    developer: 'Every connection',
    auditor: null,
  },
  { area: 'Saved queries', owner: 'Change', admin: 'Change', developer: 'Change', auditor: 'Read' },
  { area: 'Connections', owner: 'Change', admin: 'Change', developer: 'Read', auditor: 'Read' },
  { area: 'API keys and roles', owner: 'Change', admin: 'Change', developer: null, auditor: 'Read' },
  { area: 'Exports', owner: 'Change', admin: 'Change', developer: 'Read, run', auditor: 'Read' },
  { area: 'Webhooks', owner: 'Change', admin: 'Change', developer: 'Read', auditor: null },
  { area: 'Cache', owner: 'Clear', admin: 'Clear', developer: null, auditor: null },
  { area: 'Agent write approvals', owner: 'Approve', admin: 'Approve', developer: null, auditor: null },
  { area: 'Audit log, history, alerts', owner: 'Read', admin: 'Read', developer: 'Read', auditor: 'Read' },
  { area: 'Configuration file', owner: 'Apply', admin: null, developer: null, auditor: null },
  { area: 'Settings', serverOnly: true, owner: 'Read', admin: 'Read', developer: null, auditor: 'Read' },
  { area: 'Administrators', serverOnly: true, owner: 'Change', admin: null, developer: null, auditor: null },
  { area: 'Workspaces', serverOnly: true, owner: 'Change', admin: 'Read', developer: null, auditor: 'Read' },
  { area: 'Re-encrypt secrets', serverOnly: true, owner: 'Yes', admin: null, developer: null, auditor: null },
];

/** What `role` may do in `area` - held server-wide, or (serverWide false) through a workspace membership. */
export function levelIn(area: Area, role: string | null | undefined, serverWide: boolean): Level {
  if (!role || !(role in area)) return null;
  if (area.serverOnly && !serverWide) return null;
  return area[role as AdminRole];
}
