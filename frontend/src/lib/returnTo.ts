import { useLocation } from 'react-router';

// Where a new-item screen goes back to: the screen that opened it, when that screen said so (Integrations' New
// destination and New webhook open the Delivery screens), else its own list.

/** What an opener puts in the location state: the path to come back to and what to call it. */
export type ReturnTo = { back: string; backLabel: string };

export function useReturnTo(path: string, label: string): { path: string; label: string } {
  const state = useLocation().state as Partial<ReturnTo> | null;
  return state?.back && state.backLabel ? { path: state.back, label: state.backLabel } : { path, label };
}
