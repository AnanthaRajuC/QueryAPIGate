import { describe, expect, it } from 'vitest';
import { writeAccess, writeQueries } from './writeAccess';

describe('write access', () => {
  it('reads a write grant on a named query, though allow_writes is off', () => {
    const helpdesk = {
      allow_writes: false,
      queries: [
        'films',
        { name: 'close_ticket', allow_writes: true },
        { name: 'reopen', allow_writes: false },
      ],
    };
    expect(writeQueries(helpdesk)).toEqual(['close_ticket']);
    // on one query's Access tab
    expect(writeAccess(helpdesk, 'close_ticket')).toEqual({ writes: true, text: 'Writes this query' });
    expect(writeAccess(helpdesk, 'films')).toEqual({ writes: false, text: 'Read-only' });
    // on API Keys and Roles, which list the key as a whole
    expect(writeAccess(helpdesk)).toEqual({
      writes: true,
      text: 'Read-only, writes 1 query',
      title: 'Writes through close_ticket',
    });
  });

  it('counts the ops it is held to, and never reads writes into the wildcard', () => {
    const ops = {
      queries: [
        { name: 'a', allow_writes: true },
        { name: 'b', allow_writes: true },
      ],
    };
    expect(writeAccess({ ...ops, allowed_write_ops: ['update'] }, 'a')).toEqual({
      writes: true,
      text: 'Writes this query (1 op)',
      title: 'update',
    });
    expect(writeAccess(ops).text).toBe('Read-only, writes 2 queries');
    expect(writeAccess({ queries: '*' })).toEqual({ writes: false, text: 'Read-only' });
    // the key-wide flag covers every query it reaches
    expect(writeAccess({ allow_writes: true, queries: ['films'] }, 'films').text).toBe('Read/write');
    expect(writeAccess({ allow_writes: true, allowed_write_ops: ['insert', 'delete'] }).text).toBe(
      'Read/write (2 ops)',
    );
  });
});
