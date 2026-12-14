import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import type { Connection } from '@/app/data';
import { useDismiss } from '@/components/useDismiss';
import { Logo } from '@/features/integrations/Logo';
import { entryOfDb } from '@/features/integrations/connected';

// The API Designer's connection: one button that names it (its mark, name, host and database), opening a list to
// search, grouped by type. It replaces the classic Type → Host → Connection selects, which only narrowed one list.
// A listbox behind a button (the WAI-ARIA select-only combobox's keys): typing filters, ArrowUp/ArrowDown move,
// Enter picks, Escape closes and hands focus back.

function hostLabel(c: Connection) {
  return c.host ? c.host + (c.port ? ':' + c.port : '') : '(local file)';
}

/** Where a connection is, in a line: host and database, or its file. */
function whereOf(c: Connection) {
  return c.host ? `${hostLabel(c)} · ${c.database || '?'}` : c.database || '(local file)';
}

const typeName = (db: string) => entryOfDb(db)?.name ?? db;

export function ConnectionPicker({
  connections,
  value,
  usage,
  onChange,
}: {
  connections: Connection[];
  value: string;
  /** What the picked one has run, said under its name ("2 queries · 0.7ms avg"). */
  usage?: string | null;
  onChange: (name: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [find, setFind] = useState('');
  const [at, setAt] = useState(0);
  const button = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const listId = useId();
  const picked = connections.find((c) => c.name === value);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    setFind('');
    if (refocus) button.current?.focus();
  }, []);
  useDismiss(open, [button, pop], close);
  useEffect(() => {
    if (open) search.current?.focus();
  }, [open]);

  // by type, then name; a search matches a name, host, database or type
  const shown = useMemo(() => {
    const words = find.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return connections
      .filter((c) => {
        const text = `${c.name} ${whereOf(c)} ${c.db} ${typeName(c.db)}`.toLowerCase();
        return words.every((w) => text.includes(w));
      })
      .sort((a, b) => typeName(a.db).localeCompare(typeName(b.db)) || a.name.localeCompare(b.name));
  }, [connections, find]);
  const active = Math.min(at, Math.max(shown.length - 1, 0));
  const groups = useMemo(() => {
    const by = new Map<string, Connection[]>();
    for (const c of shown) by.set(typeName(c.db), [...(by.get(typeName(c.db)) ?? []), c]);
    return [...by];
  }, [shown]);

  const pick = (name: string) => {
    onChange(name);
    close(true);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setAt((active + step + shown.length) % Math.max(shown.length, 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const c = shown[active];
      if (c) pick(c.name);
    } else if (e.key === 'Tab') close(false);
  };
  const optionId = (name: string) => `${listId}-${name}`;

  return (
    <span className="cp menu-anchor">
      <button
        ref={button}
        type="button"
        id="run-connection"
        className="cp-button"
        aria-label={picked ? `Connection: ${picked.name}` : 'Connection: none'}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        title={picked ? `${picked.name} - ${typeName(picked.db)}, ${whereOf(picked)}` : 'Pick a connection'}
        onClick={() => (open ? close(false) : setOpen(true))}
        onKeyDown={(e) => {
          if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {picked ? (
          <>
            <Logo name={typeName(picked.db)} logo={entryOfDb(picked.db)?.logo} />
            <span className="cp-text">
              <span className="cp-name">
                {picked.name}
                {!picked.active && <span className="tag">inactive</span>}
              </span>
              <span className="cp-where">
                {whereOf(picked)}
                {usage ? ` · ${usage}` : ''}
              </span>
            </span>
          </>
        ) : (
          <span className="cp-text">
            <span className="cp-name">No connection</span>
            <span className="cp-where">Add one in Data, Connections</span>
          </span>
        )}
        <span className="cp-caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div ref={pop} className="cp-pop">
          <input
            ref={search}
            type="search"
            aria-label="Find a connection"
            placeholder="Find by name, host, database or type"
            aria-controls={listId}
            aria-activedescendant={shown[active] ? optionId(shown[active].name) : undefined}
            value={find}
            onChange={(e) => {
              setFind(e.target.value);
              setAt(0);
            }}
            onKeyDown={onKey}
          />
          <div id={listId} role="listbox" aria-label="Connections" className="cp-list">
            {shown.length === 0 && <div className="cp-none">Nothing matches.</div>}
            {groups.map(([type, members]) => (
              <div key={type} role="group" aria-label={type}>
                <div className="cp-group" aria-hidden="true">
                  <Logo name={type} logo={entryOfDb(members[0]!.db)?.logo} />
                  {type}
                </div>
                {members.map((c) => {
                  const i = shown.indexOf(c);
                  return (
                    <div
                      key={c.name}
                      id={optionId(c.name)}
                      role="option"
                      aria-selected={c.name === value}
                      className={i === active ? 'cp-option active' : 'cp-option'}
                      onMouseEnter={() => setAt(i)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => pick(c.name)}
                    >
                      <span className="cp-name">
                        {c.name}
                        {!c.active && <span className="tag">inactive</span>}
                      </span>
                      <span className="cp-where">{whereOf(c)}</span>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}
    </span>
  );
}
