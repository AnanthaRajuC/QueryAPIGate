// The API key lives in sessionStorage under the same name /docs uses, so signing in to either signs in to both for
// this tab. Storage can be unavailable (private windows, blocked site data), so every access is
// guarded and the Console simply behaves as signed out.
const STORAGE_KEY = 'queryapigate-key';

export function getApiKey(): string {
  try {
    return sessionStorage.getItem(STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

/** The API Designer's recent queries, this tab's (features/designer/state.ts): the SQL someone ran, with its values. */
export const RUN_HISTORY_KEY = 'queryapigate-run-history';

const leaving = new Set<() => void>();

/** Run `forget` when someone signs out of this tab: what they typed is not the next person's to read. */
export function onSignOut(forget: () => void): void {
  leaving.add(forget);
}

export function forgetSignedIn(): void {
  try {
    sessionStorage.removeItem(RUN_HISTORY_KEY);
  } catch {
    // ignored - see above
  }
  leaving.forEach((forget) => forget());
}

export function setApiKey(value: string): void {
  if (!value && getApiKey()) forgetSignedIn(); // not for another key: that is how a rotated one is entered
  try {
    if (value) sessionStorage.setItem(STORAGE_KEY, value);
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignored - see above
  }
}
