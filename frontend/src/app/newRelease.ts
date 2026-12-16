// A new release's files replace the old one's, names and all: a tab opened before it asks for a page's script that is
// gone. Reloading the page the person is going to fetches the new index, and with it the scripts there are now.
const RELOADED_KEY = 'queryapigate-reloaded-at';
const AGAIN_AFTER_MS = 60_000;

/** Reload for a script that couldn't be fetched (Vite's `vite:preloadError`) - once: a script missing again within the
 * minute is no upgrade, and the error is shown instead (ErrorBoundary). Without storage to remember it in, never. */
export function reloadForNewRelease(event: Event, reload = () => globalThis.location.reload()): void {
  try {
    const last = Number(sessionStorage.getItem(RELOADED_KEY) ?? 0);
    if (Date.now() - last < AGAIN_AFTER_MS) return;
    sessionStorage.setItem(RELOADED_KEY, String(Date.now()));
  } catch {
    return;
  }
  event.preventDefault(); // handled: not thrown as well
  reload();
}
