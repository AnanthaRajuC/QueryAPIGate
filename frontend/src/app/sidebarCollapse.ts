import { useCallback, useEffect, useState } from 'react';
import { useLocation } from 'react-router';

import { setFlowFull, useFlowFull } from '@/lib/flowFull';

// Whether the sidebar is collapsed to its icon rail, and the toggle: owned by the page frame (AppShell), its button in
// the sidebar's head, its Ctrl B in the header.

const COLLAPSE_KEY = 'queryapigate-ui-side-collapsed';

function readCollapsed() {
  try {
    return localStorage.getItem(COLLAPSE_KEY) === '1';
  } catch {
    return false;
  }
}

export type SidebarCollapse = { collapsed: boolean; toggle: () => void };

export function useSidebarCollapse(): SidebarCollapse {
  const { pathname } = useLocation();
  const [saved, setSaved] = useState(readCollapsed); // the sidebar as the viewer left it, remembered per browser
  // Help collapses the sidebar to give the docs room, each time it's opened, without changing the saved choice:
  // toggling there lasts until you leave, and other screens keep the sidebar as it was.
  const onHelp = pathname.startsWith('/help');
  const [helpCollapsed, setHelpCollapsed] = useState(true);
  const [wasOnHelp, setWasOnHelp] = useState(onHelp);
  if (onHelp !== wasOnHelp) {
    setWasOnHelp(onHelp);
    if (onHelp) setHelpCollapsed(true);
  }
  // a query's Flow in full view collapses it too, for as long as that lasts; the toggle then ends the full view
  const full = useFlowFull();
  const collapsed = full || (onHelp ? helpCollapsed : saved);
  const toggle = useCallback(() => {
    if (full) setFlowFull(false);
    else if (onHelp) setHelpCollapsed((c) => !c);
    else setSaved((c) => !c);
  }, [onHelp, full]);

  useEffect(() => {
    document.body.classList.toggle('side-collapsed', collapsed);
  }, [collapsed]);
  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSE_KEY, saved ? '1' : '0');
    } catch {
      // remembered for this page only
    }
  }, [saved]);
  return { collapsed, toggle };
}
