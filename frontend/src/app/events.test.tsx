import { render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBackend, jsonResponse } from '@/test/fakeBackend';

import { useRunEvents, type RunEvent } from './events';

afterEach(() => vi.unstubAllGlobals());

const stream = (...events: object[]) =>
  new Response(
    new ReadableStream({
      start(controller) {
        const text = events.map((e) => `id: 1\ndata: ${JSON.stringify(e)}\n\n`).join('') + ': keep-alive\n\n';
        controller.enqueue(new TextEncoder().encode(text));
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );

function Listener({ got, down }: { got: RunEvent[]; down?: (d: boolean) => void }) {
  useRunEvents((e) => got.push(e), down);
  return null;
}

describe("the server's live runs", () => {
  it('reaches every screen listening through one stream', async () => {
    const { calls } = fakeBackend({ 'GET /events': () => stream({ query: 'films' }, { query: 'rentals' }) });
    const a: RunEvent[] = [];
    const b: RunEvent[] = [];
    const view = render(
      <>
        <Listener got={a} />
        <Listener got={b} />
      </>,
    );
    await waitFor(() => expect(b.map((e) => e.query)).toEqual(['films', 'rentals']));
    expect(a.map((e) => e.query)).toEqual(['films', 'rentals']);
    expect(calls.filter((c) => c.path === '/events')).toHaveLength(1);
    expect(calls.find((c) => c.path === '/events')!.search.get('type')).toBe('query.run');
    view.unmount();
  });

  it("says it's down when the stream can't be reached", async () => {
    fakeBackend({ 'GET /events': () => jsonResponse({ error: 'Busy', code: 'too_many_streams' }, 503) });
    const down = vi.fn();
    const view = render(<Listener got={[]} down={down} />);
    await waitFor(() => expect(down).toHaveBeenLastCalledWith(true));
    view.unmount();
  });
});
