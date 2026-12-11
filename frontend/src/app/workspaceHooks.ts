import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect } from 'react';
import { useNavigate } from 'react-router';

import { DEFAULT_WORKSPACE, getWorkspace, setWorkspace, workspaceToSettle } from '@/auth/workspace';

import { useMe, useWorkspaces } from './data';

// The tab's workspace (ADR 0023): moving between them, and where a tab starts.

/** Move this tab to `name`: everything shown came from the workspace it leaves, so all of it is asked again - from
 * Home, since the screen it was on may name something the new workspace hasn't got. */
export function useSwitchWorkspace() {
  const client = useQueryClient();
  const navigate = useNavigate();
  return useCallback(
    (name: string) => {
      setWorkspace(name);
      void client.resetQueries();
      navigate('/');
    },
    [client, navigate],
  );
}

/** Where a tab starts: an administrator whose roles are all in workspaces starts in their first one - in `default`
 * they'd be refused everything - and a tab left in a workspace that's gone (or was never theirs) goes back to
 * `default` (workspaceToSettle()). Until it has moved, the API client holds every request but /api/v1/me. */
export function useSettleWorkspace() {
  const me = useMe();
  const switchTo = useSwitchWorkspace();
  const target = workspaceToSettle(me);
  useEffect(() => {
    if (target !== null) switchTo(target);
  }, [target, switchTo]);
}

/** The workspaces this tab can move to, the one it's in (listed even when the caller can't see it), and the move. */
export function useWorkspaceChoice() {
  const me = useMe();
  const list = useWorkspaces(Boolean(me.data));
  const switchTo = useSwitchWorkspace();
  const current = getWorkspace();
  const names = (list.data ?? []).map((w) => w.name);
  if (!names.includes(current)) names.unshift(current);
  return { names, current, switchTo };
}

/** The workspace this tab works in, and whether workspaces are in use here: this tab is outside `default`, or the
 * server has another one. With `default` alone, nothing needs to say which workspace a query is in. */
export function useWorkspaceInUse() {
  const { names, current } = useWorkspaceChoice();
  return { current, inUse: current !== DEFAULT_WORKSPACE || names.length > 1 };
}
