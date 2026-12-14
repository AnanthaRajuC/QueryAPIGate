import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { api, unwrap, type Schemas } from '@/api/client';
import { useCollections } from '@/app/data';
import { Field, FormActions, Loading, useFeedback } from '@/app/feedback';
import { useSchema } from '@/components/SchemaBrowser';
import { Impact, useBlockedByAccess, type Moves } from '@/features/repository/forms';

// Generate a table's read queries (experimental, production-test gap 8): pick tables, see each one's list and its
// lookups by each index - named columns, typed parameters - and save the ones wanted as drafts, or download them as a
// configuration file for `queryapigate config apply`. Nothing is saved until asked.

type Generated = Schemas['GeneratedQueries'];
type QueryInput = Schemas['QueryCreateInput'];

function download(name: string, queries: QueryInput[]) {
  const doc = { format: 'queryapigate-config', format_version: 1, queries };
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(doc, null, 2) + '\n'], { type: 'application/json' }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = `${name}-generated-queries.json`;
  link.click();
  URL.revokeObjectURL(url);
}

export function GenerateQueriesForm({ name }: { name: string }) {
  const client = useQueryClient();
  const { closeDrawer, showError, toast } = useFeedback();
  const schema = useSchema(name);
  const [filter, setFilter] = useState('');
  const [tables, setTables] = useState<string[]>([]);
  const [names, setNames] = useState<'column' | 'camel'>('column');
  const [prefix, setPrefix] = useState('');
  const [collection, setCollection] = useState('');
  const collections = useCollections();
  const moves: Moves = collection.trim() ? [[null, collection.trim()]] : [];
  const blocked = useBlockedByAccess(moves, collections.data);
  const [result, setResult] = useState<Generated | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const listed = useMemo(
    () =>
      (schema.data?.tables ?? [])
        .map((t) => t.name)
        .filter((t) => t.toLowerCase().includes(filter.trim().toLowerCase())),
    [schema.data, filter],
  );

  const generate = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST('/api/v1/connections/{name}/generate-queries', {
          params: { path: { name } },
          body: {
            tables,
            names,
            prefix: prefix.trim() || null,
            collection: collection.trim() || null,
          },
        }),
      ),
    onSuccess: (out) => {
      showError('');
      setResult(out);
      setChosen(new Set(out.queries.map((q) => q.name)));
    },
    onError: (e) => showError((e as Error).message),
  });

  const save = useMutation({
    mutationFn: async (queries: QueryInput[]) => {
      const failed: string[] = [];
      for (const query of queries) {
        const { error } = await api.POST('/api/v1/queries', { body: { ...query, publish: false } });
        if (error) failed.push(`${query.name}: ${(error as { error?: string }).error ?? 'not saved'}`);
      }
      return { saved: queries.length - failed.length, failed };
    },
    onSuccess: ({ saved, failed }) => {
      void client.invalidateQueries({ queryKey: ['queries'] });
      void client.invalidateQueries({ queryKey: ['collections'] });
      if (failed.length) {
        showError(`Saved ${saved}; not saved: ${failed.join('; ')}`);
        return;
      }
      closeDrawer();
      toast(
        `Saved ${saved} ${saved === 1 ? 'query' : 'queries'} as drafts - publish them from the API Repository`,
      );
    },
    onError: (e) => showError((e as Error).message),
  });

  const toggle = (set: Set<string>, value: string) => {
    const next = new Set(set);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    return next;
  };
  const picked = result?.queries.filter((q) => chosen.has(q.name)) ?? [];

  if (result) {
    return (
      <div className="form" id="generated-queries">
        <p className="d-desc">
          {result.queries.length} {result.queries.length === 1 ? 'query' : 'queries'} from {tables.join(', ')}
          : each table&apos;s list, a page at a time, and a lookup by each index. Read the SQL, leave out what
          the API shouldn&apos;t show, then save them as drafts or download them as a file for{' '}
          <span className="mono">queryapigate config apply</span>.
        </p>
        {result.notes.length ? (
          <ul className="hint" id="generated-notes">
            {result.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        ) : null}
        {result.queries.map((q) => (
          <details key={q.name} className="panel" style={{ padding: '6px 10px', marginBottom: 6 }}>
            <summary>
              <label onClick={(e) => e.stopPropagation()}>
                <input
                  type="checkbox"
                  checked={chosen.has(q.name)}
                  onChange={() => setChosen((set) => toggle(set, q.name))}
                />{' '}
                <span className="name">{q.name}</span>
              </label>{' '}
              <span className="dim">{q.description}</span>
            </summary>
            <pre className="code">{q.sql}</pre>
            {q.parameters && Object.keys(q.parameters).length ? (
              <div className="mono dim">
                {Object.entries(q.parameters).map(([p, rule]) => (
                  <div key={p}>
                    :{p} {JSON.stringify(rule)}
                  </div>
                ))}
              </div>
            ) : null}
          </details>
        ))}
        {moves.length > 0 && <Impact moves={moves} info={collections.data} all />}
        <div className="form-actions">
          <button type="button" className="btn" onClick={() => setResult(null)}>
            Back
          </button>
          <button
            type="button"
            className="btn ghost"
            disabled={!picked.length}
            onClick={() => download(name, picked)}
          >
            Download file
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!picked.length || save.isPending || blocked}
            onClick={() => save.mutate(picked)}
          >
            Save {picked.length} as drafts
          </button>
        </div>
      </div>
    );
  }

  return (
    <form
      className="form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (tables.length) generate.mutate();
      }}
    >
      <p className="d-desc">
        <span className="tag-chip">experimental</span> Each table&apos;s read queries, as a repository&apos;s{' '}
        <span className="mono">findAll</span> and <span className="mono">findBy…</span> methods had them:
        every column named, a lookup by each index with its parameters typed from the columns. Nothing is
        saved until you choose.
      </p>
      <Field id="gen-tables" label="Tables">
        {schema.isPending ? (
          <Loading />
        ) : (
          <>
            <input
              id="gen-tables"
              type="search"
              placeholder="Filter tables"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <div className="panel" style={{ maxHeight: 260, overflow: 'auto', padding: '4px 8px' }}>
              {listed.map((t) => (
                <label key={t} style={{ display: 'block' }}>
                  <input
                    type="checkbox"
                    checked={tables.includes(t)}
                    onChange={() =>
                      setTables((list) => (list.includes(t) ? list.filter((x) => x !== t) : [...list, t]))
                    }
                  />{' '}
                  <span className="mono">{t}</span>
                </label>
              ))}
            </div>
          </>
        )}
      </Field>
      <Field id="gen-names" label="Names">
        <select id="gen-names" value={names} onChange={(e) => setNames(e.target.value as 'column' | 'camel')}>
          <option value="column">As the columns are named</option>
          <option value="camel">camelCase, as a JPA entity's JSON (created_at AS "createdAt")</option>
        </select>
      </Field>
      <Field
        id="gen-prefix"
        label="Name prefix"
        hint="Before each query's name: asset_ gives asset_orders_list."
      >
        <input id="gen-prefix" type="text" value={prefix} onChange={(e) => setPrefix(e.target.value)} />
      </Field>
      <Field id="gen-collection" label="Collection" hint="Optional: the collection the queries go in.">
        <input
          id="gen-collection"
          type="text"
          value={collection}
          onChange={(e) => setCollection(e.target.value)}
        />
      </Field>
      {moves.length > 0 && <Impact moves={moves} info={collections.data} all />}
      <FormActions onCancel={closeDrawer}>
        <button type="submit" className="btn primary" disabled={!tables.length || generate.isPending}>
          Generate queries
        </button>
      </FormActions>
    </form>
  );
}
