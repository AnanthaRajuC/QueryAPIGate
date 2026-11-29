// Which Settings tab was open last, kept while the page lives - /settings opens it again, as the classic screen kept
// its section. A tab has its own link too (/settings/<tab>).
let tab = 'general';

export const lastTab = () => tab;

export function rememberTab(id: string) {
  tab = id;
}

// And the group open in each tab that is split into groups (/settings/<tab>/<group>).
const groups: Record<string, string> = {};

export const lastGroup = (tab: string) => groups[tab];

export function rememberGroup(tab: string, group: string) {
  groups[tab] = group;
}

/** Back to the first tab, each at its first group - for tests. */
export function resetSettingsTab() {
  tab = 'general';
  for (const key of Object.keys(groups)) delete groups[key];
}
