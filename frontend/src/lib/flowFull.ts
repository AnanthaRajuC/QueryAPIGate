import { useSyncExternalStore } from 'react';

// A query's Flow tab in full view: the sidebar collapsed (for now - the viewer's saved choice is kept), and the
// section's tabs, the examples line, the API list and the query's head hidden, so the diagram has the screen. A
// class on <body> hides them (console.css); the header reads it to collapse the sidebar.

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
