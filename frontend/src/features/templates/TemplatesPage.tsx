import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';

import { api, unwrap } from '@/api/client';
import { useCan } from '@/app/data';
import { useFeedback } from '@/app/feedback';
import { DEFAULT_WORKSPACE, getWorkspace } from '@/auth/workspace';
import { PageTitle } from '@/components/PageTitle';
import { SectionActions } from '@/components/SectionActions';

import {
  CATEGORIES,
  EXAMPLE_SCENARIOS,
  TEMPLATES,
  recentTemplates,
  type Category,
  type Scenario,
  type Template,
} from './templates';

// API templates (/templates): a gallery of common API shapes, each opening a screen that builds it from a table
// (UseTemplatePage) and then New API, filled in. Its tabs: the templates, the example scenarios - whole setups on the
// sample database, loaded one at a time by the server (POST /api/v1/examples {scenarios}) - and the templates used
// last on this browser.

type Tab = 'templates' | 'scenarios' | 'recent';

/** A call's path through the gateway, as on the Home flow: the caller, the API, what it goes through. */
export function MiniFlow({ steps }: { steps: string[] }) {
  return (
    <div className="tp-flow" aria-hidden="true">
      {steps.map((s, i) => (
        <span key={s + i} className="tp-step">
          {i > 0 && <span className="tp-arrow">→</span>}
          <span
            className={s === 'API' || s === 'APIs' ? 'tp-node api' : i === 0 ? 'tp-node caller' : 'tp-node'}
          >
            {s}
          </span>
        </span>
      ))}
    </div>
  );
}

function Card({
  name,
  line,
  chips,
  flow,
  foot,
  action,
}: {
  name: string;
  line: string;
  chips: string[];
  flow: string[];
  foot: ReactNode;
  action: ReactNode;
}) {
  return (
    <article className="tp-card" aria-label={name}>
      <MiniFlow steps={flow} />
      <h3>{name}</h3>
      <p>{line}</p>
      <ul className="tp-chips">
        {chips.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <div className="tp-foot">
        <span className="tp-meta">{foot}</span>
        {action}
      </div>
    </article>
  );
}

const matches = (needle: string, ...text: string[]) => text.join(' ').toLowerCase().includes(needle);

export function TemplatesPage() {
  const can = useCan();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [category, setCategory] = useState<Category | 'all'>('all');
  const [q, setQ] = useState('');
  const scenariosShown = getWorkspace() === DEFAULT_WORKSPACE && can('examples.write');
  const asked = params.get('tab') as Tab | null;
  const tab: Tab = asked === 'recent' || (asked === 'scenarios' && scenariosShown) ? asked : 'templates';
  const recent = recentTemplates();
  const needle = q.trim().toLowerCase();

  const templateCard = (t: Template) => (
    <Card
      key={t.id}
      name={t.name}
      line={t.line}
      chips={t.chips}
      flow={t.flow}
      foot={CATEGORIES.find((c) => c.id === t.category)!.label}
      action={
        <Link className="btn sm" to={`/templates/${t.id}`} aria-label={`Use template: ${t.name}`}>
          Use template →
        </Link>
      }
    />
  );

  let body: ReactNode;
  if (tab === 'scenarios') {
    body = <Scenarios needle={needle} />;
  } else {
    const list = (tab === 'recent' ? recent : TEMPLATES).filter(
      (t) =>
        (tab === 'recent' || category === 'all' || t.category === category) &&
        matches(needle, t.name, t.line, ...t.chips),
    );
    body = (
      <>
        {tab === 'templates' && (
          <div className="seg tp-cats" role="tablist" aria-label="Templates by kind">
            {[{ id: 'all' as const, label: 'All' }, ...CATEGORIES].map((c) => (
              <button
                key={c.id}
                type="button"
                role="tab"
                aria-selected={category === c.id}
                className={category === c.id ? 'on' : undefined}
                onClick={() => setCategory(c.id)}
              >
                {c.label}{' '}
                <span className="n">
                  {c.id === 'all' ? TEMPLATES.length : TEMPLATES.filter((t) => t.category === c.id).length}
                </span>
              </button>
            ))}
          </div>
        )}
        {list.length ? (
          <div className="tp-grid">{list.map(templateCard)}</div>
        ) : (
          <div className="empty">
            <strong>
              {needle
                ? `No template matches “${q.trim()}”`
                : tab === 'recent'
                  ? 'No template used yet on this browser'
                  : 'No templates of this kind'}
            </strong>
          </div>
        )}
      </>
    );
  }

  const tabButton = (id: Tab, label: string, n?: number) => (
    <button
      key={id}
      type="button"
      role="tab"
      aria-selected={tab === id}
      className={tab === id ? 'on' : undefined}
      onClick={() => setParams(id === 'templates' ? {} : { tab: id })}
    >
      {label}
      {n === undefined ? null : <span className="count">{n}</span>}
    </button>
  );
  return (
    <>
      <PageTitle tab>API templates</PageTitle>
      <SectionActions>
        <button type="button" className="btn" onClick={() => navigate('/queries/new/api')}>
          Blank API
        </button>
      </SectionActions>
      <p className="tp-line">
        Start from a pattern: pick a connection and a table, and New API opens filled in. You review it and
        save as usual.
      </p>
      <div className="settings-tabbar">
        <div className="subtabs" role="tablist" aria-label="API templates">
          {tabButton('templates', 'Templates', TEMPLATES.length)}
          {scenariosShown && tabButton('scenarios', 'Example scenarios', EXAMPLE_SCENARIOS.length)}
          {tabButton('recent', 'Recent', recent.length)}
        </div>
        <div className="settings-tools">
          <input
            type="search"
            className="search"
            aria-label="Filter templates"
            placeholder="Filter templates…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQ('');
            }}
          />
        </div>
      </div>
      <div role="tabpanel">{body}</div>
    </>
  );
}

/** The example scenarios: each loads on its own, with what it needs, and says when it is in. */
function Scenarios({ needle }: { needle: string }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const { toast, showError } = useFeedback();
  const [busy, setBusy] = useState<string | null>(null);
  const status = useQuery({
    queryKey: ['examples'],
    queryFn: async () => unwrap(await api.GET('/api/v1/examples')),
    retry: false,
  });
  const loaded = new Set(status.data?.scenarios ?? []);

  const load = async (s: Scenario) => {
    setBusy(s.id);
    try {
      const res = unwrap(await api.POST('/api/v1/examples', { body: { scenarios: [s.id] } }));
      showError('');
      const added = res.added.queries.length + (res.added.workspace?.queries.length ?? 0);
      toast(`Loaded ${s.name}${added ? `: ${added} ${added === 1 ? 'API' : 'APIs'}` : ''}`);
      await client.invalidateQueries();
    } catch (e) {
      showError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const list = EXAMPLE_SCENARIOS.filter((s) => matches(needle, s.name, s.line, s.id, ...s.chips));
  return (
    <>
      <p className="tp-line">
        Whole working setups on the sample database: APIs, a role, its key. Load one on its own - the rest
        stay as they are - and remove them all from API Repository.
      </p>
      {list.length ? (
        <div className="tp-grid">
          {list.map((s) => {
            const done = loaded.has(s.id);
            const where = s.id === 'example-stores' ? '/workspaces' : '/queries';
            return (
              <Card
                key={s.id}
                name={s.name}
                line={s.line}
                chips={s.chips}
                flow={['Keys', 'APIs', 'Sample DB']}
                foot={<span className="mono">{s.id}</span>}
                action={
                  done ? (
                    <button
                      type="button"
                      className="btn sm"
                      aria-label={`Open: ${s.name}`}
                      onClick={() => navigate(where)}
                    >
                      <span className="dot ok" /> Loaded · open
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn sm"
                      aria-label={`Load scenario: ${s.name}`}
                      disabled={busy !== null || status.isPending}
                      onClick={() => void load(s)}
                    >
                      {busy === s.id ? 'Loading…' : 'Load scenario →'}
                    </button>
                  )
                }
              />
            );
          })}
        </div>
      ) : (
        <div className="empty">
          <strong>No scenario matches</strong>
        </div>
      )}
    </>
  );
}
