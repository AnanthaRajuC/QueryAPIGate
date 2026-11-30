import { DEFAULT_WORKSPACE, getWorkspace } from '@/auth/workspace';

import { useMe, useWorkspaces } from './data';
import { useSwitchWorkspace } from './workspaceHooks';

/** The workspaces this tab can move to, the one it's in (listed even when the caller can't see it), and the move. */
function useWorkspaceChoice() {
  const me = useMe();
  const list = useWorkspaces(Boolean(me.data));
  const switchTo = useSwitchWorkspace();
  const current = getWorkspace();
  const names = (list.data ?? []).map((w) => w.name);
  if (!names.includes(current)) names.unshift(current);
  return { names, current, switchTo };
}

/** The workspace this tab works in, always in the top bar - whichever screen is open, it says which workspace the
 * connections, queries and keys on it belong to - and the move to another. With no other to move to, just its name.
 * `default` is quiet; any other workspace is an accent pill, so being outside `default` stands out. */
export function WorkspaceChip() {
  const { names, current, switchTo } = useWorkspaceChoice();
  const inDefault = current === DEFAULT_WORKSPACE;
  return (
    <label
      className={inDefault ? 'ws-chip is-default' : 'ws-chip'}
      id="workspace-chip"
      title={`This tab works in the ${current} workspace (ADR 0023)`}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="m12 3 9 4.5-9 4.5-9-4.5Z" />
        <path d="m3 12 9 4.5 9-4.5" />
        <path d="m3 16.5 9 4.5 9-4.5" />
      </svg>
      {names.length < 2 ? (
        <span className="ws-chip-name">{current}</span>
      ) : (
        <select
          id="workspace"
          aria-label="Workspace"
          value={current}
          onChange={(e) => switchTo(e.target.value)}
        >
          {names.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      )}
    </label>
  );
}
