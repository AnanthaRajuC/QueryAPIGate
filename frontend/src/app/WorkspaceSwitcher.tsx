import { DEFAULT_WORKSPACE } from '@/auth/workspace';
import { WorkspaceIcon } from '@/components/icons';

import { useWorkspaceChoice } from './workspaceHooks';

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
      <WorkspaceIcon />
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
