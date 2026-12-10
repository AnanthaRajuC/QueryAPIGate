import { useEffect, useSyncExternalStore } from 'react';

// A query's Flow or Metrics tab in full view: the sidebar collapsed (for now - the viewer's saved choice is kept), and
// the section's tabs, the examples line, the API list and the query's head hidden, so the tab has the screen. A class
// on <body> hides them (console.css); the header reads it to collapse the sidebar. The button is FullViewButton.

let on = false;
const listeners = new Set<() => void>();

export function setFlowFull(value: boolean) {
  if (value === on) return;
  on = value;
  document.body.classList.toggle('flow-full', value);
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useFlowFull() {
  return useSyncExternalStore(
    subscribe,
    () => on,
    () => false,
  );
}

/** For a tab that offers full view: it ends with Esc, and whenever the tab goes (another tab, another query, another
 * screen). Returns whether it's on. */
export function useFullViewHere() {
  const full = useFlowFull();
  useEffect(() => () => setFlowFull(false), []);
  useEffect(() => {
    if (!full) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFlowFull(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [full]);
  return full;
}
