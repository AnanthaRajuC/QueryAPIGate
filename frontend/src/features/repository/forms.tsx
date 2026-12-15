import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';

import { api, unwrap } from '@/api/client';
import { useAllQueries, useCan, useCollections, useConnections, type CollectionsInfo } from '@/app/data';
import { Field, FormActions, useFeedback } from '@/app/feedback';
import { MaskRulesField } from '@/features/access/MaskRules';
import { maskPayload, type MaskRule } from '@/features/access/maskRules';
import { Cautions, FormTabs, SummaryFacts } from '@/features/access/newForm';
import { useFormTabs } from '@/features/access/newFormTabs';
import { SchemaField, useSchema } from '@/components/SchemaBrowser';
import { SqlEditor, type SqlEditorHandle } from '@/components/SqlEditor';
import { sqlParams } from '@/lib/sql';
import type { WebhookPreset } from '@/features/webhooks/shared';

import {
  planNote,
  useQueryActions,
  useSaveQuery,
  type Query,
  type QueryCreateInput,
  type QueryVersion,
  type QueryVersionInput,
} from './api';
import { reportError } from './shared';
import { StepsEditor } from './StepsEditor';
import {
  draftsOf,
  newStep,
  objectLists,
  stepParameters,
  stepsBody,
  type QueryStep,
  type StepDraft,
} from './stepsModel';

// The classic API Repository drawers (ui.py openQueryForm, openMoveForm, openNewCollectionForm,
// openRenameCollectionForm) - same fields, labels and hints. One addition: "Save as draft", because a version is
// now a draft until it is published (ADR 0001). The primary Save publishes at once, exactly as Save always did.
// New API is a screen of its own (NewApiPage: `page`), its fields in sections beside a summary, like New API key - and
// so is New collection (NewCollection.tsx); a new version, a move and a rename stay in the drawer.

// ---- New API / New version ----

/** Before publishing a new version (ADR 0034): what it changes against the published one, from Validate - and when
 * that breaks something for callers who ran the query in the last 7 days, whether to publish anyway. Warn, never block:
 * the API publishes either way. A check that fails says nothing and lets the save go on. */
async function confirmChanges(name: string, body: QueryVersionInput) {
  try {
    const check = unwrap(await api.POST('/api/v1/queries/validate', { body: { ...body, name } }));
    const breaking = (check.changes?.changes ?? []).filter((c) => c.breaking);
    const callers = check.changes?.callers ?? [];
    if (!breaking.length || !callers.length) return true;
    const lines = breaking.map((c) =>
      c.change === 'removed'
        ? `- ${c.column} is removed`
        : c.change === 'kind'
          ? `- ${c.column} changes from ${String(c.from)} to ${String(c.to)}`
          : `- ${c.column} ${c.to ? 'may now be null' : 'is never null now'}`,
    );
    return window.confirm(
      `Publishing this version of ${name} changes what its callers get:\n${lines.join('\n')}\n\n` +
        `Called in the last 7 days by: ${callers.join(', ')}.\n\nPublish anyway?`,
    );
  } catch {
    return true;
  }
}

/** What a new API starts from: the Access map's "New API on <table>" (a connection and SQL), API Designer's Save
 * as API - its query, typed parameters and masking, and a note on what it ran against - or an API template, which
 * fills in the rest too. */
export interface QueryStarter {
  connection: string;
  sql?: string;
  parameters?: Record<string, unknown>;
  mask?: MaskRule[];
  name?: string;
  description?: string;
  tags?: string[];
  keyset?: string[];
  collection?: string;
  /** Sent with the version as they are, and shown in the summary: the form has no fields for them. */
  extra?: Pick<QueryVersionInput, 'cache_ttl' | 'rate_limit' | 'columns'>;
  /** A webhook to make once it's saved (an Events template's): New webhook opens with these, only its events. */
  webhook?: { types: string[]; suffix: string; description: string };
  /** Steps in one transaction (ADR 0040) instead of `sql` - an Insert template's - and the one that answers, when
   * not the last. */
  steps?: QueryStep[];
  result?: string;
  /** Said beside Save, with the cautions. */
  note?: string;
  notes?: string[];
  /** Where Cancel goes back to, and what to call it. */
  back?: string;
  backLabel?: string;
}

/** New API, or (with `base`) a new version of one, pre-filled from a `starter` when there is one. `page`: laid out for
 * its own screen (NewApiPage) instead of the drawer. */
export function QueryForm({
  base,
  starter,
  page = false,
}: {
  base?: { query: Query; version: QueryVersion; etag: string | null };
  starter?: QueryStarter;
  page?: boolean;
}) {
  const navigate = useNavigate();
  const can = useCan();
  const { closeDrawer, showError, toast } = useFeedback();
  const connections = useConnections();
  const queries = useAllQueries();
  // on its own screen, the sections are tabs (newForm.tsx)
  const { tab, setTab, reveal } = useFormTabs('api');
  const collectionsInfo = useCollections();
  const save = useSaveQuery();
  const editor = useRef<SqlEditorHandle>(null);
  const prefill = base?.version;
  const isMongo0 = prefill?.query_type === 'mongo';

  const [filename, setFilename] = useState(base?.query.name ?? starter?.name ?? '');
  const [author, setAuthor] = useState(prefill?.author ?? '');
  const [connection, setConnection] = useState(prefill?.connection_name ?? starter?.connection ?? '');
  const [sql, setSql] = useState(
    isMongo0 && prefill?.mongo
      ? JSON.stringify(
          {
            collection: prefill.mongo.mongo_collection,
            filter: prefill.mongo.mongo_filter ?? {},
            ...(prefill.mongo.mongo_projection ? { projection: prefill.mongo.mongo_projection } : {}),
            ...(prefill.mongo.mongo_sort ? { sort: prefill.mongo.mongo_sort } : {}),
          },
          null,
          2,
        )
      : (prefill?.sql ?? starter?.sql ?? ''),
  );
  const [description, setDescription] = useState(prefill?.description ?? starter?.description ?? '');
  const [collection, setCollection] = useState(base ? '' : (starter?.collection ?? ''));
  const [tags, setTags] = useState((prefill?.tags ?? starter?.tags ?? []).join(', '));
  const [mask, setMask] = useState<MaskRule[]>(prefill?.mask ?? starter?.mask ?? []);
  const [keyset, setKeyset] = useState((prefill?.keyset ?? starter?.keyset ?? []).join(', '));
  const [params, setParams] = useState(() => {
    const given = prefill?.parameters ?? starter?.parameters;
    return given && Object.keys(given).length ? JSON.stringify(given, null, 2) : '';
  });
  // one statement, or steps in one transaction (ADR 0040)
  const startSteps = prefill ? prefill.steps : starter?.steps;
  const startResult = prefill ? prefill.result : starter?.result;
  const [shape, setShape] = useState<'one' | 'steps'>(startSteps?.length ? 'steps' : 'one');
  const [stepDrafts, setStepDrafts] = useState<StepDraft[]>(() =>
    startSteps?.length ? draftsOf(startSteps) : [newStep([])],
  );
  const [result, setResult] = useState(() => {
    const last = startSteps?.[startSteps.length - 1]?.name;
    return startResult && startResult !== last ? startResult : '';
  });

  const dialect = connections.data?.find((c) => c.name === connection)?.db;
  const isMongo = dialect === 'mongo';
  const schema = useSchema(connection || undefined);
  const completion = useMemo(
    () => Object.fromEntries((schema.data?.tables ?? []).map((t) => [t.name, t.columns.map((c) => c.name)])),
    [schema.data],
  );
  const withSteps = shape === 'steps' && !isMongo;
  const refs = isMongo
    ? []
    : withSteps
      ? stepParameters(
          stepDrafts.map((d) => ({
            name: d.name.trim(),
            sql: d.sql,
            for_each: d.forEach || null,
            as: d.as.trim() || null,
          })),
        )
      : sqlParams(sql);
  const nextVersion = base ? base.query.latest_version + 1 : null;
  const named = queries.data?.find((q) => q.name === filename.trim());
  const moves: Moves = !base && collection.trim() ? [[named?.collection ?? null, collection.trim()]] : [];
  // a name that's taken is a new version, or an error that says what to do: neither gives anyone access
  const blocked = useBlockedByAccess(moves, collectionsInfo.data) && !named;

  function submit(publish: boolean) {
    return (event?: FormEvent) => {
      event?.preventDefault();
      let parameters: Record<string, unknown> = {};
      if (params.trim()) {
        try {
          parameters = JSON.parse(params) as Record<string, unknown>;
        } catch (e) {
          showError('query_parameters is not valid JSON: ' + (e as Error).message, {
            errors: { query_parameters: (e as Error).message },
          });
          reveal('q-params');
          return;
        }
      }
      const name = filename.trim();
      const body: QueryVersionInput = {
        author,
        description,
        tags: tags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        connection_name: connection || undefined,
        parameters: parameters as QueryVersionInput['parameters'],
        publish,
        ...(base ? {} : starter?.extra),
      };
      if (isMongo) {
        let doc: { collection?: string; filter?: object; projection?: object; sort?: object };
        try {
          doc = sql.trim() ? (JSON.parse(sql) as typeof doc) : {};
        } catch (e) {
          showError('The query must be valid JSON: ' + (e as Error).message, {
            errors: { sql_query: (e as Error).message },
          });
          if (page) setTab('runs');
          return;
        }
        if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !doc.collection) {
          showError(
            'The query must be a JSON object with a "collection" field, e.g. {"collection": "users", "filter": {}}.',
            {
              errors: { sql_query: 'collection is required' },
            },
          );
          return;
        }
        Object.assign(body, {
          query_type: 'mongo',
          mongo_collection: doc.collection,
          mongo_filter: doc.filter ?? {},
        });
        if (doc.projection) body.mongo_projection = doc.projection as Record<string, never>;
        if (doc.sort) body.mongo_sort = doc.sort as Record<string, never>;
      } else {
        if (withSteps) {
          body.steps = stepsBody(stepDrafts);
          if (result && stepDrafts.some((d) => d.name.trim() === result)) body.result = result;
        } else body.sql = sql;
        const rules = maskPayload(mask, undefined);
        if (rules) body.mask = rules;
        const keys = keyset
          .split(',')
          .map((k) => k.trim())
          .filter(Boolean);
        if (keys.length && !withSteps) body.keyset = keys;
      }
      // As before: saving under a name that already exists adds a version to it.
      const existing = queries.data?.find((q) => q.name === name);
      const chosen = collection.trim();
      if (!base && chosen && existing && (existing.collection ?? '') !== chosen) {
        showError(
          `“${name}” already exists${existing.collection ? ' in collection ' + existing.collection : ' with no collection'}. Save it without a collection here, then use “Move…” — that shows which keys gain or lose access first.`,
        );
        return;
      }
      const createBody: QueryCreateInput = { ...body, name, ...(chosen ? { collection: chosen } : {}) };
      const input =
        base || existing
          ? ({ kind: 'version', name: base?.query.name ?? name, etag: base?.etag ?? null, body } as const)
          : ({ kind: 'create', body: createBody } as const);
      void (async () => {
        if (publish && input.kind === 'version' && !isMongo && !(await confirmChanges(input.name, body)))
          return;
        save.mutate(input, {
          onSuccess: (saved) => {
            showError('');
            closeDrawer();
            const version = saved.latest_version;
            toast(
              `Saved ${saved.name} v${version}${publish ? '' : ' as a draft'}${planNote(saved.plan_check)}`,
            );
            const path = `/queries/${encodeURIComponent(saved.name)}`;
            const hook = base ? undefined : starter?.webhook;
            if (hook && can('webhooks.write')) {
              // then its webhook, filled in: only this API's events; Cancel comes back to the API
              const webhook: WebhookPreset = {
                name: `${saved.name.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '')}-${hook.suffix}`,
                types: hook.types,
                filters: { query: saved.name },
                description: hook.description,
              };
              navigate('/webhooks/new', { state: { back: path, backLabel: saved.name, webhook } });
            } else navigate(path);
          },
          onError: (e) => reportError(showError, e),
        });
      })();
    };
  }

  const nameField = (
    <Field
      id="q-filename"
      label="Filename"
      hint="Letters, digits, spaces, “.”, “_” and “-”. Saving an existing name adds a version."
    >
      <input
        id="q-filename"
        value={filename}
        placeholder="films_by_rating"
        required
        autoComplete="off"
        spellCheck={false}
        readOnly={Boolean(base)}
        autoFocus={!base}
        onChange={(e) => setFilename(e.target.value)}
      />
    </Field>
  );
  const authorAndConnection = (
    <div className="grid2">
      <Field id="q-author" label="Author">
        <input
          id="q-author"
          value={author}
          required
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setAuthor(e.target.value)}
        />
      </Field>
      <Field id="q-connection" label="Default connection">
        <select id="q-connection" value={connection} onChange={(e) => setConnection(e.target.value)}>
          <option value="">(none — must be given at run time)</option>
          {connection && !connections.data?.some((c) => c.name === connection) ? (
            <option value={connection}>{connection}</option>
          ) : null}
          {(connections.data ?? []).map((c) => (
            <option key={c.name} value={c.name}>
              {c.name + (c.active ? '' : ' (inactive)')}
            </option>
          ))}
        </select>
      </Field>
    </div>
  );
  const shapeField = !isMongo && (
    <div className="seg query-shape" role="group" aria-label="What it runs">
      <button
        type="button"
        aria-pressed={!withSteps}
        className={withSteps ? undefined : 'on'}
        onClick={() => setShape('one')}
      >
        One statement
      </button>
      <button
        type="button"
        aria-pressed={withSteps}
        className={withSteps ? 'on' : undefined}
        title="Statements run in order in one transaction - a record and its children in one call"
        onClick={() => {
          // the statement so far becomes the first step
          if (sql.trim() && stepDrafts.length === 1 && !stepDrafts[0]!.sql.trim())
            setStepDrafts([{ ...stepDrafts[0]!, sql }]);
          setShape('steps');
        }}
      >
        Steps
        <span className="tag experimental">experimental</span>
      </button>
    </div>
  );
  const stepsField = (
    <div className="field">
      <label>
        Steps
        <span className="type">all in one transaction - :step.column for an earlier step&apos;s row</span>
      </label>
      <StepsEditor
        steps={stepDrafts}
        onChange={setStepDrafts}
        result={result}
        onResult={setResult}
        lists={objectLists(params)}
        dialect={dialect}
        schema={completion}
      />
    </div>
  );
  const sqlField = withSteps ? (
    <>
      {shapeField}
      {stepsField}
    </>
  ) : (
    <div className="field">
      {shapeField}
      <label htmlFor="q-sql">
        {isMongo ? 'Query' : 'SQL'}
        <span className="type">
          {isMongo
            ? 'a find() filter document - use ":name" for bound parameters'
            : 'use :name for bound parameters'}
        </span>
      </label>
      <SqlEditor
        handle={editor}
        id="q-sql"
        value={sql}
        onChange={setSql}
        dialect={dialect}
        schema={completion}
        label={isMongo ? 'Query' : 'SQL'}
        placeholder={
          isMongo
            ? '{"collection": "orders", "filter": {"status": ":status"}}'
            : 'SELECT * FROM t WHERE id = :id'
        }
      />
      <div className="refs">
        {refs.length > 0 && <span className="hint">Bound in the query:</span>}
        {refs.map((n) => (
          <span key={n} className="tag">
            :{n}
          </span>
        ))}
      </div>
    </div>
  );
  const schemaField = (
    <SchemaField
      connection={connection}
      dialect={dialect}
      editor={editor}
      isMongo={isMongo}
      onPreview={(table) => {
        closeDrawer();
        navigate('/designer', { state: { preview: { connection, table } } });
      }}
    />
  );
  const descriptionField = (
    <Field id="q-description" label="Description">
      <input
        id="q-description"
        value={description}
        required
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => setDescription(e.target.value)}
      />
    </Field>
  );
  const collectionField = !base && (
    <div className="field">
      <label htmlFor="q-collection">Collection</label>
      <input
        id="q-collection"
        list="q-collection-list"
        placeholder="optional — e.g. reporting"
        autoComplete="off"
        spellCheck={false}
        value={collection}
        onChange={(e) => setCollection(e.target.value)}
      />
      <datalist id="q-collection-list">
        {Object.keys(collectionsInfo.data?.collections ?? {})
          .sort()
          .map((c) => (
            <option key={c} value={c} />
          ))}
      </datalist>
      <div className="hint">
        Optional. Lowercase letters, digits, “.”, “_” and “-”. Later, use “Move…” to change it.
      </div>
      {moves.length > 0 && <Impact moves={moves} info={collectionsInfo.data} />}
    </div>
  );
  const tagsField = (
    <Field id="q-tags" label="Tags">
      <input
        id="q-tags"
        value={tags}
        placeholder="comma-separated"
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => setTags(e.target.value)}
      />
    </Field>
  );
  const keysetField = !isMongo && !withSteps && (
    <Field
      id="q-keyset"
      label="Cursor pagination (keyset)"
      hint="Optional. Result columns the rows are ordered by — unique together, never null — as in an ORDER BY, e.g. “created_at desc, id”. Each page then answers with a cursor for the next."
    >
      <input
        id="q-keyset"
        value={keyset}
        placeholder="e.g. created_at desc, id"
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => setKeyset(e.target.value)}
      />
    </Field>
  );
  const paramsField = (
    <Field
      id="q-params"
      label="query_parameters"
      hint="JSON object: name → type, or {type, min, max, default, description}."
    >
      <textarea
        id="q-params"
        spellCheck={false}
        placeholder='{"id": {"type": "int", "min": 1}}'
        value={params}
        onChange={(e) => setParams(e.target.value)}
      />
    </Field>
  );
  const maskField = !isMongo && (
    <MaskRulesField id="q-mask" rules={mask} onChange={setMask} who="every caller of this query" />
  );
  const saveButtons = (
    <>
      <button
        type="button"
        className="btn"
        disabled={save.isPending || blocked}
        title="Save without publishing: callers keep getting the published version"
        onClick={() => submit(false)()}
      >
        Save as draft
      </button>
      <button type="submit" className="btn primary" disabled={save.isPending || blocked}>
        {nextVersion ? `Save as v${nextVersion}` : 'Save'}
      </button>
    </>
  );

  if (!page) {
    return (
      <form className="form" noValidate onSubmit={submit(true)}>
        {nameField}
        {authorAndConnection}
        {sqlField}
        {schemaField}
        {descriptionField}
        {collectionField}
        {tagsField}
        {keysetField}
        {paramsField}
        {maskField}
        <FormActions onCancel={closeDrawer}>{saveButtons}</FormActions>
      </form>
    );
  }

  // its own screen: the same fields in sections, beside what the API will be
  const name = filename.trim();
  const keys = keyset
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  const rules = mask.filter((m) => m.column.trim()).length;
  const facts: [string, ReactNode][] = [
    [
      'Endpoint',
      name ? (
        <span className="mono">
          {withSteps ? 'POST' : 'GET'} /q/{name}
        </span>
      ) : (
        '—'
      ),
    ],
    ['Connection', connection ? `${connection}${dialect ? ` (${dialect})` : ''}` : 'Given at run time'],
    ['Parameters', refs.length ? refs.map((r) => ':' + r).join(', ') : 'None'],
    ['Collection', collection.trim() || 'None'],
    [
      'Tags',
      tags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
        .join(', ') || 'None',
    ],
  ];
  if (withSteps)
    facts.push([
      'Steps',
      `${stepDrafts.length} in one transaction, answered by ${result || stepDrafts[stepDrafts.length - 1]?.name.trim() || 'the last'}`,
    ]);
  if (!isMongo) {
    if (!withSteps) facts.push(['Pagination', keys.length ? `Cursor on ${keys.join(', ')}` : 'None set']);
    facts.push(['Masking', rules ? `${rules} rule${rules === 1 ? '' : 's'}` : 'None of its own']);
  }
  const extra = starter?.extra;
  if (extra?.cache_ttl) facts.push(['Cache', `${extra.cache_ttl} s`]);
  if (extra?.rate_limit) facts.push(['Rate limit', `${extra.rate_limit}, across every caller`]);
  if (extra?.columns && Object.keys(extra.columns).length)
    facts.push(['Column descriptions', String(Object.keys(extra.columns).length)]);
  if (starter?.webhook) facts.push(['Then', `New webhook: ${starter.webhook.types.join(', ')}`]);
  const cautions: string[] = [];
  if (named)
    cautions.push(`${named.name} exists already: saving adds version ${named.latest_version + 1} to it.`);
  if (!connection)
    cautions.push(
      withSteps
        ? 'Steps run on their own connection: choose a default connection.'
        : 'No default connection: every call must name one.',
    );
  if (starter?.note) cautions.push(starter.note);
  cautions.push(...(starter?.notes ?? []));
  return (
    <form className="newkey" noValidate onSubmit={submit(true)} aria-label="New API">
      <div className="newkey-main">
        <FormTabs
          label="New API"
          active={tab}
          onSelect={setTab}
          tabs={[
            {
              id: 'api',
              title: 'API',
              sub: 'Its name is its endpoint, GET /q/<name>.',
              body: (
                <>
                  {nameField}
                  {authorAndConnection}
                  {descriptionField}
                </>
              ),
            },
            {
              id: 'runs',
              title: 'What it runs',
              sub: 'Each :name in it is a parameter its callers pass.',
              body: (
                <>
                  {sqlField}
                  {schemaField}
                </>
              ),
            },
            {
              id: 'parameters',
              title: 'Parameters',
              sub: 'Their types and limits, checked before the query runs.',
              badge: refs.length || undefined,
              body: paramsField,
            },
            {
              id: 'collection',
              title: 'Collection and tags',
              sub: 'A key granted the collection can call it.',
              body: (
                <>
                  {collectionField}
                  {tagsField}
                </>
              ),
            },
            ...(isMongo
              ? []
              : [
                  {
                    id: 'results',
                    title: 'Results',
                    sub: 'How its rows page, and what they show of personal data.',
                    body: (
                      <>
                        {keysetField}
                        {maskField}
                      </>
                    ),
                  },
                ]),
          ]}
        />
      </div>
      <aside className="panel newkey-side" aria-label="Summary">
        <div className="panel-bar">
          <h2>Summary</h2>
        </div>
        <dl className="newkey-facts" id="newapi-summary">
          <SummaryFacts lines={facts} />
        </dl>
        <Cautions cautions={cautions} />
        <div className="newkey-actions">
          <Link to={starter?.back ?? '/queries'} className="btn ghost">
            Cancel
          </Link>
          {saveButtons}
        </div>
      </aside>
    </form>
  );
}

// ---- Who gains or loses access when queries change collection (ui.py impactNodeMany) ----

/** Each query's collection now, and the one it would be in. */
export type Moves = [string | null, string | null][];

function accessChange(moves: Moves, info: CollectionsInfo | undefined) {
  const reaching = (c: string | null, kind: 'keys' | 'roles') =>
    c && info?.collections[c] ? info.collections[c]![kind] : [];
  const minus = (a: string[], b: string[]) => a.filter((x) => !b.includes(x));
  const acc = {
    keysGain: new Set<string>(),
    keysLose: new Set<string>(),
    rolesGain: new Set<string>(),
    rolesLose: new Set<string>(),
  };
  moves.forEach(([from, to]) => {
    minus(reaching(to, 'keys'), reaching(from, 'keys')).forEach((x) => acc.keysGain.add(x));
    minus(reaching(from, 'keys'), reaching(to, 'keys')).forEach((x) => acc.keysLose.add(x));
    minus(reaching(to, 'roles'), reaching(from, 'roles')).forEach((x) => acc.rolesGain.add(x));
    minus(reaching(from, 'roles'), reaching(to, 'roles')).forEach((x) => acc.rolesLose.add(x));
  });
  return acc;
}

/** Whether these moves give a key or role access that the signed-in administrator's role can't give: the server would
 * refuse them (access.write), so the form doesn't offer to try. */
export function useBlockedByAccess(moves: Moves, info: CollectionsInfo | undefined) {
  const can = useCan();
  const acc = accessChange(moves, info);
  return (acc.keysGain.size > 0 || acc.rolesGain.size > 0) && !can('access.write');
}

/** `all`: every one of several queries makes the same move. */
export function Impact({
  moves,
  info,
  all = false,
}: {
  moves: Moves;
  info: CollectionsInfo | undefined;
  all?: boolean;
}) {
  const acc = accessChange(moves, info);
  const blocked = useBlockedByAccess(moves, info);
  const one = moves.length === 1 && !all;
  const lines: [string, string[], boolean][] = [];
  if (acc.keysGain.size)
    lines.push([
      `Keys that will gain access to ${one ? 'this query' : all ? 'these queries' : 'some of these queries'}: `,
      [...acc.keysGain],
      true,
    ]);
  if (acc.keysLose.size)
    lines.push([`Keys that will lose access to ${one ? 'it' : 'some of them'}: `, [...acc.keysLose], true]);
  if (acc.rolesGain.size) {
    lines.push([
      `Roles that will include ${one ? 'it' : 'them'} (affects only keys created from them later): `,
      [...acc.rolesGain],
      false,
    ]);
  }
  if (acc.rolesLose.size) {
    lines.push([
      `Roles that will no longer include ${one ? 'it' : 'some of them'} (keys already created from them are unaffected): `,
      [...acc.rolesLose],
      false,
    ]);
  }
  return (
    <div className="impact">
      {!lines.length && <span className="hint">No key’s access changes.</span>}
      {lines.map(([text, names, warn]) => (
        <div key={text} className="hint" style={warn ? { color: 'var(--warn)' } : undefined}>
          {text}
          <strong>{names.join(', ')}</strong>
        </div>
      ))}
      {blocked && (
        <div className="hint" style={{ color: 'var(--danger)' }}>
          Giving them access takes an owner or admin.
        </div>
      )}
    </div>
  );
}

// ---- Move… ----

export function MoveForm({ query, etag }: { query: Query; etag: string | null }) {
  const { closeDrawer, showError, toast } = useFeedback();
  const info = useCollections();
  const actions = useQueryActions(query.name);
  const current = query.collection ?? '';
  const [choice, setChoice] = useState(current);
  const [newName, setNewName] = useState('');
  const target = choice === '__new__' ? newName.trim() : choice;
  const names = Object.keys(info.data?.collections ?? {}).sort();
  const moves: Moves = [[current || null, target || null]];
  const blocked = useBlockedByAccess(moves, info.data);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (choice === '__new__' && !target) {
      showError('Enter a name for the new collection.');
      return;
    }
    if (target === current) {
      closeDrawer();
      return;
    }
    actions.move.mutate(
      { collection: target || null, etag },
      {
        onSuccess: () => {
          showError('');
          closeDrawer();
          toast(query.name + (target ? ' → ' + target : ' removed from its collection'));
        },
        onError: (err) => reportError(showError, err),
      },
    );
  };
  return (
    <form className="form" noValidate onSubmit={submit}>
      <div className="hint">
        Moving a query is not a new version. A key granted a collection can run every query in it — so this
        changes what other keys can reach:
      </div>
      <Field id="mv-select" label="Collection">
        <select id="mv-select" value={choice} onChange={(e) => setChoice(e.target.value)}>
          <option value="">No collection</option>
          {names.map((c) => (
            <option key={c} value={c}>
              {`${c} (${info.data!.collections[c]!.queries.length})`}
            </option>
          ))}
          <option value="__new__">New collection…</option>
        </select>
      </Field>
      {choice === '__new__' && (
        <Field id="mv-new" label="New collection name" hint="Lowercase letters, digits, “.”, “_” and “-”.">
          <input
            id="mv-new"
            placeholder="e.g. reporting"
            autoComplete="off"
            spellCheck={false}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
          />
        </Field>
      )}
      <div>
        {target === current ? (
          <span className="hint">No change.</span>
        ) : (
          <Impact moves={moves} info={info.data} />
        )}
      </div>
      <FormActions onCancel={closeDrawer}>
        <button type="submit" className="btn primary" disabled={actions.move.isPending || blocked}>
          Move
        </button>
      </FormActions>
    </form>
  );
}

// ---- Rename collection ----

export function RenameCollectionForm({ name }: { name: string }) {
  const client = useQueryClient();
  const { closeDrawer, showError, toast } = useFeedback();
  const info = useCollections();
  const known = info.data?.collections[name] ?? { queries: [], keys: [], roles: [] };
  const [to, setTo] = useState(name);
  const [merge, setMerge] = useState(false);
  const [busy, setBusy] = useState(false);
  const target = to.trim();
  const clash = target !== name && Boolean(info.data?.collections[target]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!target || target === name) {
      showError('Enter a different name.');
      return;
    }
    if (clash && !merge) {
      showError(`“${target}” already exists — tick “Merge” to combine them.`);
      return;
    }
    setBusy(true);
    try {
      unwrap(
        await api.PATCH('/api/v1/collections/{name}', {
          params: { path: { name } },
          body: { name: target, merge },
        }),
      );
      showError('');
      closeDrawer();
      toast(`Renamed ${name} → ${target}`);
      void client.invalidateQueries();
    } catch (err) {
      reportError(showError, err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="form" noValidate onSubmit={submit}>
      <div className="hint">
        {`Renames ${known.queries.length}${known.queries.length === 1 ? ' query' : ' queries'} and updates ${known.keys.length}${
          known.keys.length === 1 ? ' key' : ' keys'
        } and ${known.roles.length}${known.roles.length === 1 ? ' role' : ' roles'} that are granted it. No key loses access at any point.`}
      </div>
      <Field id="rn-name" label="New name">
        <input
          id="rn-name"
          autoComplete="off"
          spellCheck={false}
          autoFocus
          value={to}
          onChange={(e) => setTo(e.target.value)}
        />
      </Field>
      {clash && (
        <label className="switch">
          <input id="rn-merge" type="checkbox" checked={merge} onChange={(e) => setMerge(e.target.checked)} />
          Merge into the existing collection
          <span className="hint">— also how to finish a rename that was interrupted part-way</span>
        </label>
      )}
      <FormActions onCancel={closeDrawer}>
        <button type="submit" className="btn primary" disabled={busy}>
          Rename
        </button>
      </FormActions>
    </form>
  );
}
