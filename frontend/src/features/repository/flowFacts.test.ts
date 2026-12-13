import { describe, expect, it } from 'vitest';
import type { RoleEntry } from '@/app/data';
import { role } from '@/test/fixtures';
import { grantFacts } from './flowFacts';

/** A role's grants as the Inspector reads them (the fixture leaves out the limits it doesn't need). */
const grants = (name: string, extra: Record<string, unknown>) => role(name, extra) as unknown as RoleEntry;

const writes = (...args: Parameters<typeof grantFacts>) =>
  grantFacts(...args)
    .flatMap((f) => f.rows)
    .find(([term]) => term === 'Writes')?.[1];

describe("the Flow Diagram Inspector's Writes row", () => {
  it('reads a write grant on one named query', () => {
    const desk = grants('desk', {
      connections: [],
      queries: ['films', { name: 'close_ticket', allow_writes: true }],
      allowed_write_ops: ['update'],
    });
    expect(writes(desk, null, 'close_ticket')).toBe('through this query: update');
    expect(writes(desk, null, 'films')).toBe('only through close_ticket');
    expect(writes(grants('reader', { connections: ['lite'] }), null, 'films')).toBe('read only');
    expect(writes(grants('admin', { allow_writes: true }), null, 'films')).toBe('allowed: any');
  });
});
