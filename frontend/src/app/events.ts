import { useEffect, useLayoutEffect, useRef } from 'react';

import { apiFetch } from '@/api/client';

// The server's live runs (GET /events?type=query.run): one stream for the whole Console, however many screens listen
// - each holds one of the server's request threads, four at most by default (app.py stream_events()). Opened when the
// first screen listens, closed when the last stops; a stream that can't be reached, or drops, is tried again every
// 15 seconds while anyone listens, and they're told it's down meanwhile - Home polls instead.

/** A run as /events tells it (events.py run_payload()): `query` null for ad-hoc SQL. */
export interface RunEvent {
  type: string;
  source: string | null;
  query: string | null;
  version: number | null;
  connection_name: string | null;
  entry: {
    key_name?: string | null;
    transport?: string | null;
    destination?: string | null;
    status?: string;
    duration_ms?: number | null;
  };
}

type Listener = { run: (event: RunEvent) => void; down?: (down: boolean) => void };

const listeners = new Set<Listener>();
let controller: AbortController | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let isDown = false;

const RETRY_MS = 15_000;

function setDown(down: boolean) {
  isDown = down;
  listeners.forEach((l) => l.down?.(down));
}

async function connect() {
  const own = new AbortController();
  controller = own;
  try {
    const response = await apiFetch('/events?type=query.run', { signal: own.signal });
    if (!response.ok || !response.body) throw new Error('stream unavailable');
    setDown(false);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        const data = part
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => line.slice(6))
          .join('\n');
        if (!data) continue;
        let event: RunEvent;
        try {
          event = JSON.parse(data) as RunEvent;
        } catch {
          continue;
        }
        listeners.forEach((l) => l.run(event));
      }
    }
  } catch {
    // down: said below, and tried again
  }
  if (own.signal.aborted || controller !== own) return;
  controller = null;
  setDown(true);
  if (listeners.size) retry = setTimeout(() => void connect(), RETRY_MS);
}

function listen(listener: Listener) {
  listeners.add(listener);
  if (isDown) listener.down?.(true);
  if (!controller && !retry) void connect();
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    controller?.abort();
    controller = null;
    if (retry) clearTimeout(retry);
    retry = null;
    isDown = false;
  };
}

/** Calls `onRun` with each live run while the calling screen is open, and `onDown` with whether the stream is down. */
export function useRunEvents(onRun: (event: RunEvent) => void, onDown?: (down: boolean) => void) {
  const handlers = useRef({ onRun, onDown });
  useLayoutEffect(() => {
    handlers.current = { onRun, onDown };
  });
  useEffect(
    () =>
      listen({
        run: (event) => handlers.current.onRun(event),
        down: (down) => handlers.current.onDown?.(down),
      }),
    [],
  );
}
