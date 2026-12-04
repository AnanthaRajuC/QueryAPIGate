import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ChangeEvent, type FormEvent } from 'react';
import { useNavigate } from 'react-router';

import { ApiError, api, unwrap, type Schemas } from '@/api/client';
import { useCan } from '@/app/data';
import { Field, FormActions, useFeedback } from '@/app/feedback';

import { rememberPlanCheck } from './api';

// Import collection (POST /api/v1/collections/import): a bundle written by `queryapigate collection export` - pick the
// file, see what would happen to each query (a dry run, asked again whenever the file, the collection or the choice
// for existing queries changes), and import. The server checks the whole bundle first and writes every query or none,
// as the command line does.

type Plan = Schemas['CollectionImport'];
type Policy = 'skip' | 'new-version' | 'fail';

const COLLECTION_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

const POLICIES: { value: Policy; label: string; hint: string }[] = [
  { value: 'skip', label: 'Leave them as they are', hint: 'Only queries that don’t exist yet are imported.' },
  {
    value: 'new-version',
    label: 'Add a new version',
    hint: 'Published at once. Not to a query filed in another collection - that would change who reaches it.',
  },
  { value: 'fail', label: 'Stop the import', hint: 'Nothing is imported if any of them exists.' },
];

const OUTCOME: Record<Plan['queries'][number]['outcome'], string> = {
  created: 'New',
  new_version: 'New version',
  skipped: 'Skipped - exists',
  conflict: 'Blocked - exists',
};

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const names = (items: string[]) => items.join(', ');

async function runImport(bundle: unknown, collection: string, onConflict: Policy, dryRun: boolean) {
  return unwrap(
    await api.POST('/api/v1/collections/import', {
      body: {
        bundle: bundle as Record<string, unknown>,
        on_conflict: onConflict,
        collection: collection || null,
        dry_run: dryRun,
      },
    }),
  );
}

export function ImportCollectionForm() {
  const can = useCan();
  const client = useQueryClient();
  const navigate = useNavigate();
  const { closeDrawer, showError, toast } = useFeedback();
  const [file, setFile] = useState<{ name: string; bundle: unknown } | null>(null);
  const [fileError, setFileError] = useState('');
  const [collection, setCollection] = useState('');
  const [onConflict, setOnConflict] = useState<Policy>('skip');

  const target = collection.trim();
  const bundleCollection = (file?.bundle as { collection?: unknown } | undefined)?.collection;
  const validTarget = !target || COLLECTION_RE.test(target);
  const preview = useQuery({
    queryKey: ['collection-import-preview', file?.name, file?.bundle, target, onConflict],
    queryFn: () => runImport(file!.bundle, target, onConflict, true),
    enabled: Boolean(file) && validTarget,
    retry: false,
    gcTime: 0,
  });

  const pick = async (e: ChangeEvent<HTMLInputElement>) => {
    const chosen = e.target.files?.[0];
    setFile(null);
    setFileError('');
    if (!chosen) return;
    try {
      const bundle = JSON.parse(await chosen.text()) as { collection?: unknown };
      setFile({ name: chosen.name, bundle });
      setCollection(typeof bundle.collection === 'string' ? bundle.collection : '');
    } catch {
      setFileError(`${chosen.name} isn’t JSON - choose the file \`queryapigate collection export\` wrote.`);
    }
  };

  const save = useMutation({
    mutationFn: () => runImport(file!.bundle, target, onConflict, false),
    onSuccess: (done) => {
      showError('');
      void client.invalidateQueries({ queryKey: ['queries'] });
      void client.invalidateQueries({ queryKey: ['collections'] });
      const created = done.queries.filter((q) => q.outcome === 'created');
      const versions = done.queries.filter((q) => q.outcome === 'new_version');
      // what it published, its plans checked (experimental): each shown on its query's SQL tab
      const checks = done.plan_checks ?? [];
      checks.forEach((check) => rememberPlanCheck(client, check, 'import'));
      const flagged = checks.filter((check) => check.findings.length).map((check) => check.query);
      closeDrawer();
      toast(
        `Imported into ${done.collection}: ${plural(created.length, 'new query', 'new queries')}` +
          (versions.length ? `, ${plural(versions.length, 'new version')}` : '') +
          (flagged.length
            ? ` - ${plural(flagged.length, 'plan')} to look at (Query plan on the SQL tab): ${names(flagged)}`
            : '') +
          (done.plan_checks_complete === false
            ? ' - some plans were not checked: queryapigate check-plans'
            : ''),
      );
      const first = created[0] ?? versions[0];
      if (first) navigate(`/queries/${encodeURIComponent(first.name)}`);
    },
    onError: (error) => {
      if (error instanceof ApiError) showError(error.message, { status: error.status });
      else showError((error as Error).message);
    },
  });

  const plan = preview.data;
  const count = (outcome: string) => plan?.queries.filter((q) => q.outcome === outcome).length ?? 0;
  const created = count('created');
  const versions = count('new_version');
  const skipped = count('skipped');
  const conflicts = count('conflict');
  const writes = created + versions;
  const gaining = plan ? [...plan.gaining_access.keys, ...plan.gaining_access.roles] : [];
  const blockedByAccess = gaining.length > 0 && !can('access.write');
  const ready = Boolean(plan) && !conflicts && writes > 0 && !blockedByAccess && !save.isPending;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ready) save.mutate();
  };

  return (
    <form className="form" noValidate onSubmit={submit} aria-label="Import collection">
      <div className="hint">
        A bundle written by <code>queryapigate collection export</code>: each query’s latest SQL, parameters,
        description and masking. Never keys, roles, connection details or run history - a query names its
        connection, which must exist here to run.
      </div>
      <Field id="imp-file" label="Bundle file">
        <input id="imp-file" type="file" accept=".json,application/json" onChange={(e) => void pick(e)} />
      </Field>
      {fileError ? (
        <div className="hint import-problem" role="alert">
          {fileError}
        </div>
      ) : null}
      {file ? (
        <>
          <Field
            id="imp-collection"
            label="Into collection"
            hint={
              !validTarget
                ? 'Not a valid name - lowercase letters, digits, “.”, “_” and “-”, starting with a letter or digit.'
                : bundleCollection && target && target !== bundleCollection
                  ? `Instead of the bundle’s own, ${bundleCollection}.`
                  : 'The bundle’s own - change it to file them under another name.'
            }
          >
            <input
              id="imp-collection"
              value={collection}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setCollection(e.target.value)}
            />
          </Field>
          <fieldset className="import-policy">
            <legend>Queries that already exist</legend>
            {POLICIES.map((p) => (
              <label key={p.value} className="import-choice">
                <input
                  type="radio"
                  name="imp-on-conflict"
                  value={p.value}
                  checked={onConflict === p.value}
                  onChange={() => setOnConflict(p.value)}
                />
                <span>
                  {p.label}
                  <span className="hint">{p.hint}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <section className="import-preview" aria-label="What the import would do">
            {preview.isPending && validTarget ? (
              <span className="hint">Checking the bundle…</span>
            ) : preview.isError ? (
              <div className="hint import-problem" role="alert">
                {preview.error.message}
              </div>
            ) : plan ? (
              <>
                <p className="import-summary">
                  <b>{plural(created, 'new query', 'new queries')}</b>
                  {` · ${plural(versions, 'new version')} · ${skipped} skipped`}
                  {conflicts ? <span className="import-problem">{` · ${conflicts} blocked`}</span> : null}
                </p>
                {conflicts ? (
                  <p className="hint import-problem">
                    {onConflict === 'fail'
                      ? 'These already exist, so nothing would be imported. Leave them as they are, or add a new version.'
                      : 'These are filed in another collection: a new version would change who reaches them. Move them first, or leave them as they are.'}
                  </p>
                ) : null}
                {!writes && !conflicts ? (
                  <p className="hint">Nothing to import: every query in it already exists here.</p>
                ) : null}
                {writes && !conflicts ? (
                  <p className="hint" id="import-plan-note">
                    What it publishes on PostgreSQL or MySQL has its plan checked - <code>EXPLAIN</code>,
                    never run - and the import says which read or sort a big table. A warning only
                    (experimental).
                  </p>
                ) : null}
                {plan.missing_connections.length ? (
                  <p className="hint import-warn">
                    {`Not defined here: ${names(plan.missing_connections)}. Their queries are imported, and fail until ${
                      plan.missing_connections.length === 1 ? 'it is' : 'they are'
                    } added.`}
                  </p>
                ) : null}
                {gaining.length ? (
                  <p className={'hint ' + (blockedByAccess ? 'import-problem' : 'import-warn')}>
                    {`${names([
                      ...plan.gaining_access.keys.map((k) => `key ${k}`),
                      ...plan.gaining_access.roles.map((r) => `role ${r}`),
                    ])} ${gaining.length === 1 ? 'is' : 'are'} granted ${plan.collection}, and will reach these queries.`}
                    {blockedByAccess ? ' That takes an owner or admin.' : ''}
                  </p>
                ) : null}
                <div className="import-table">
                  <table className="grid">
                    <thead>
                      <tr>
                        <th>Query</th>
                        <th>Connection</th>
                        <th>What happens</th>
                      </tr>
                    </thead>
                    <tbody>
                      {plan.queries.map((q) => (
                        <tr key={q.name} data-name={q.name} className={'import-' + q.outcome}>
                          <td>
                            <span className="mono">{q.name}</span>
                            {q.description ? <div className="dim">{q.description}</div> : null}
                          </td>
                          <td className={q.connection_missing ? 'import-warn' : undefined}>
                            {q.connection_name ?? '—'}
                            {q.connection_missing ? ' (not here)' : ''}
                          </td>
                          <td>
                            {OUTCOME[q.outcome]}
                            {q.current_collection && q.current_collection !== plan.collection
                              ? ` (in ${q.current_collection})`
                              : ''}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : null}
          </section>
        </>
      ) : null}
      <FormActions onCancel={closeDrawer}>
        <button type="submit" className="btn primary" disabled={!ready}>
          {save.isPending ? 'Importing…' : writes ? `Import ${plural(writes, 'query', 'queries')}` : 'Import'}
        </button>
      </FormActions>
    </form>
  );
}
