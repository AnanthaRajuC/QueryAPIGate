import { useState, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate, useLocation } from 'react-router';

import { ApiError } from '@/api/client';
import { useApiKeys, useCan, useRoles } from '@/app/data';
import { Empty, Loading, useFeedback } from '@/app/feedback';
import { useWorkspaceInUse } from '@/app/workspaceHooks';
import { DEFAULT_WORKSPACE } from '@/auth/workspace';
import { useFlowFull } from '@/lib/flowFull';

import {
  planNote,
  useQueryActions,
  useQueryDetail,
  useQueryStats,
  useVersionHistory,
  type Query,
  type QueryVersion,
} from './api';
import { MoveForm, QueryForm } from './forms';
import { queryReach } from './reach';
import { AccessTab, HistoryTab, RunTab, SqlTab, type AccessPart } from './tabs';
import { CacheTab } from './cacheTab';
import { ConnectTab, type ConnectView } from './connectTab';
import { LifecycleTab } from './lifecycleTab';
import { LimitsTab } from './limitsTab';
import { FlowTab } from './flow';
import { QueryMetricsTab } from './metrics';
import { StatStrip } from './stats';
import { Time } from '@/components/Time';
import { ManagedTag } from '@/components/Managed';
import { MoreIcon, WorkspaceIcon } from '@/components/icons';
import { MenuButton, type MenuEntry } from '@/components/Menu';

// The classic saved-query detail panel (ui.py renderDetail): title row with the version switcher and actions,
// description, meta, stat tiles, requests-per-day chart and the subtabs. Publishing (drafts, ADR 0001) is shown
// with the classic pill and buttons: Published / Draft / Previous, and Publish, Roll back or Unpublish.

type TabId =
  'run' | 'sql' | 'history' | 'metrics' | 'access' | 'flow' | 'cache' | 'limits' | 'lifecycle' | 'connect';

/** Where a tab name opens - the ten tabs, and the eleven there used to be (a link from Home, or one saved before):
 * API Keys and Roles are sections of Access now, Curl, CLI and MCP sections of Connect. Cache, Limits and Lifecycle
 * were one tab, Cache & limits, whose name - `cache` - opens Cache. */
const OPENS: Record<string, { tab: TabId; part?: AccessPart | ConnectView }> = {
  run: { tab: 'run' },
  sql: { tab: 'sql' },
  history: { tab: 'history' },
  metrics: { tab: 'metrics' },
  access: { tab: 'access' },
  cache: { tab: 'cache' },
  limits: { tab: 'limits' },
  lifecycle: { tab: 'lifecycle' },
  connect: { tab: 'connect' },
  keys: { tab: 'access', part: 'keys' },
  roles: { tab: 'access', part: 'roles' },
  flow: { tab: 'flow' },
  curl: { tab: 'connect', part: 'curl' },
  cli: { tab: 'connect', part: 'cli' },
  mcp: { tab: 'connect', part: 'mcp' },
};

const STATUS_LABEL: Record<QueryVersion['status'], string> = {
  published: 'Published',
  draft: 'Draft',
  previous: 'Previous',
};

export function QueryDetail({ name }: { name: string | undefined }) {
  const detail = useQueryDetail(name);
  if (!name) {
    return (
      <div id="query-detail" className="panel detail">
        <Empty title="No query selected">
          Pick a saved query to run it, read its SQL or see its history.
        </Empty>
      </div>
    );
  }
  if (detail.isPending) {
    return (
      <div id="query-detail" className="panel detail">
        <Loading />
      </div>
    );
  }
  if (detail.isError) {
    const missing = detail.error instanceof ApiError && detail.error.code === 'query_not_found';
    return (
      <div id="query-detail" className="panel detail">
        <Empty title={missing ? 'No such query' : 'Couldn’t load this query'}>
          {missing ? `There is no saved query named “${name}”.` : detail.error.message}
        </Empty>
      </div>
    );
  }
  return <Detail key={name} query={detail.data.data} etag={detail.data.etag} />;
}

function Detail({ query, etag }: { query: Query; etag: string | null }) {
  const full = useFlowFull();
  const latest = query.versions[query.versions.length - 1]!;
  // Home's request rows open a query on its History tab, at the version that ran
  const opened = useLocation().state as { tab?: string; version?: number } | null;
  // a query opens on Metrics, unless a link says which tab
  const opens = OPENS[opened?.tab ?? ''] ?? OPENS.metrics!;
  const [versionNumber, setVersionNumber] = useState(opened?.version ?? latest.version);
  const [tab, setTab] = useState<TabId>(opens.tab);
  // the section or view a tab name from before opens (a Home link to 'keys'): once, then the tab's own default
  const [part, setPart] = useState(opens.part);
  // A new version saved from the drawer becomes the latest: follow it, as the classic view does.
  const [seenLatest, setSeenLatest] = useState(latest.version);
  if (seenLatest !== latest.version) {
    setSeenLatest(latest.version);
    setVersionNumber(latest.version);
  }
  const v = query.versions.find((x) => x.version === versionNumber) ?? latest;
  const isLatest = v.version === latest.version;
  const history = useVersionHistory(query.name, v.version);
  const runs = history.data ?? [];
  const stats = useQueryStats(query.name, v.version);
  const keys = useApiKeys();
  const roles = useRoles();
  const reach = queryReach(
    keys.data ?? {},
    roles.data ?? {},
    query.name,
    query.collection,
    v.connection_name,
  );

  const tabButton = (id: TabId, label: string, count?: number) => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === id}
      data-subtab={id}
      className={tab === id ? 'on' : ''}
      onClick={() => {
        setTab(id);
        setPart(undefined);
      }}
    >
      {label}
      {count !== undefined ? <span className="count">{count ? String(count) : ''}</span> : null}
    </button>
  );

  // in full view the tabs move up into the header, after the query's name, so the tab below has the screen
  const slot = full ? document.getElementById('header-tabs') : null;
  const inHeader = (tabs: ReactElement) =>
    slot
      ? createPortal(
          <div className="top-tabs">
            <span className="top-tabs-name" title={query.name}>
              {query.name}
            </span>
            {tabs}
          </div>,
          slot,
        )
      : tabs;

  return (
    <div id="query-detail" className="panel detail">
      <div className="d-head">
        <div className="d-title">
          <h3>
            {query.name} <ManagedTag kind="queries" name={query.name} />
          </h3>
          {query.versions.length > 1 ? (
            <div className="versions" role="group" aria-label="Version">
              {query.versions.map((x) => (
                <button
                  key={x.version}
                  type="button"
                  className={x.version === v.version ? 'on' : ''}
                  title={x.version === latest.version ? 'Latest version' : 'Version ' + x.version}
                  onClick={() => setVersionNumber(x.version)}
                >
                  v{x.version}
                </button>
              ))}
            </div>
          ) : (
            <span className="vbadge">v{v.version}</span>
          )}
          {isLatest ? null : (
            <span className="hint" title={`The latest is v${latest.version}`}>
              older version
            </span>
          )}
          <QueryWorkspace
            onOpen={() => {
              setTab('access');
              setPart(undefined);
            }}
          />
          <span
            className={`d-status ${v.status === 'published' ? 'ok' : 'off'}`}
            title={statusTitle(v, query)}
          >
            <i aria-hidden="true" />
            {STATUS_LABEL[v.status]}
          </span>
          {v.cache_ttl ? (
            <span
              className="d-cache"
              title={`Served from cache for ${v.cache_ttl}s after each run - see the Cache tab`}
            >
              Cached {v.cache_ttl}s
            </span>
          ) : null}
          {v.rate_limit || v.max_concurrent ? (
            <span className="d-cache" title="This query's own limits, for every caller - see the Limits tab">
              Limited{' '}
              {[
                v.rate_limit &&
                  (v.rate_limit_burst ? `${v.rate_limit} · burst ${v.rate_limit_burst}` : v.rate_limit),
                v.max_concurrent && `${v.max_concurrent} at once`,
              ]
                .filter(Boolean)
                .join(', ')}
            </span>
          ) : null}
          {v.deprecated ? (
            <span
              className="d-deprecated"
              title={`Deprecated since ${v.deprecated}${v.successor ? ` - use ${v.successor} instead` : ''} - see the Lifecycle tab`}
            >
              {v.sunset && v.sunset <= new Date().toISOString().slice(0, 10)
                ? `Retired ${v.sunset}`
                : v.sunset
                  ? `Deprecated · sunset ${v.sunset}`
                  : 'Deprecated'}
            </span>
          ) : null}
          {v.keyset?.length ? (
            <span className="d-cache" title="Paged with a cursor, in this order (X-Next-Cursor)">
              Cursor: {v.keyset.join(', ')}
            </span>
          ) : null}
          <span className="spacer" />
          <span className="d-actions">
            <HeadActions query={query} v={v} etag={etag} />
          </span>
        </div>
        {v.description ? <p className="d-desc">{v.description}</p> : null}
        <dl className="d-meta">
          <MetaItem k="Connection" v={v.connection_name || '—'} />
          <MetaItem k="Author" v={v.author || '—'} />
          <MetaItem k="Modified" v={<Time value={v.last_modified_at || v.created_at} seconds={false} />} />
          {v.tags.length ? (
            <div className="d-tags">
              <dt className="visually-hidden">Tags</dt>
              {v.tags.map((t) => (
                <dd key={t} className="tag-chip">
                  {t}
                </dd>
              ))}
            </div>
          ) : null}
        </dl>
        <StatStrip stats={stats.data} />
        {inHeader(
          <div className="subtabs" role="tablist" aria-label={query.name}>
            {tabButton('run', 'Run')}
            {tabButton('sql', 'SQL')}
            {tabButton('history', 'History', runs.length)}
            {tabButton('metrics', 'Metrics')}
            {tabButton('access', 'Access')}
            {tabButton('flow', 'Flow Diagram')}
            {tabButton('cache', 'Cache')}
            {tabButton('limits', 'Limits')}
            {tabButton('lifecycle', 'Lifecycle')}
            {tabButton('connect', 'Connect')}
          </div>,
        )}
      </div>
      <div className="d-body">
        {tab === 'run' && <RunTab query={query} v={v} />}
        {tab === 'sql' && <SqlTab query={query} v={v} />}
        {tab === 'history' && <HistoryTab query={query} v={v} etag={etag} runs={runs} />}
        {tab === 'metrics' && <QueryMetricsTab query={query} v={v} />}
        {tab === 'access' && (
          <AccessTab
            query={query}
            v={v}
            reach={reach}
            keys={keys.data ?? {}}
            roles={roles.data ?? {}}
            focus={part as AccessPart | undefined}
          />
        )}
        {tab === 'flow' && (
          <FlowTab query={query} v={v} reach={reach} keys={keys.data ?? {}} roles={roles.data ?? {}} />
        )}
        {tab === 'cache' && <CacheTab query={query} v={v} etag={etag} />}
        {tab === 'limits' && (
          <LimitsTab
            query={query}
            v={v}
            etag={etag}
            reach={reach}
            keys={keys.data ?? {}}
            roles={roles.data ?? {}}
          />
        )}
        {tab === 'lifecycle' && <LifecycleTab query={query} v={v} etag={etag} onVersion={setVersionNumber} />}
        {tab === 'connect' && (
          <ConnectTab query={query} v={v} etag={etag} view={part as ConnectView | undefined} />
        )}
      </div>
    </div>
  );
}

function statusTitle(v: QueryVersion, query: Query) {
  if (v.status === 'published') return `Served at ${query.endpoint}`;
  if (v.status === 'draft') return `Not served - only the admin key can run it, with ?version=${v.version}`;
  return `Served before; still runnable with ?version=${v.version}`;
}

/** The workspace the query is in, beside its version - when workspaces are in use; with `default` alone, nothing. It
 * opens Access, whose first line says what the workspace means for who can call it. */
function QueryWorkspace({ onOpen }: { onOpen: () => void }) {
  const { current, inUse } = useWorkspaceInUse();
  if (!inUse) return null;
  return (
    <button
      type="button"
      className={current === DEFAULT_WORKSPACE ? 'd-ws is-default' : 'd-ws'}
      title={`In the ${current} workspace: only its own API keys and roles can call it - see the Access tab`}
      onClick={onOpen}
    >
      <WorkspaceIcon />
      <span className="visually-hidden">Workspace </span>
      {current}
    </button>
  );
}

function MetaItem({ k, v }: { k: string; v: string | ReactElement }) {
  return (
    <div>
      <dt>{k}</dt>
      <dd title={typeof v === 'string' ? v : undefined}>{v}</dd>
    </div>
  );
}

/** Publish or Roll back (for a version that isn't the one served), New version, and a ⋯ menu: Move…, Unpublish
 * and the Delete items, each with its confirmation. */
function HeadActions({ query, v, etag }: { query: Query; v: QueryVersion; etag: string | null }) {
  const can = useCan();
  const navigate = useNavigate();
  const { openDrawer, showError, toast } = useFeedback();
  const actions = useQueryActions(query.name);
  const writer = can('queries.write');

  const report = (error: unknown) => {
    if (error instanceof ApiError && error.code === 'precondition_failed') {
      showError(
        'This query changed while you were looking at it - it has been reloaded. Check it and try again.',
        { status: 412 },
      );
    } else {
      showError((error as Error).message, error instanceof ApiError ? { status: error.status } : {});
    }
  };
  const publish = () =>
    actions.publish.mutate(
      { version: v.version, etag },
      {
        onSuccess: (published) => {
          showError('');
          toast(
            (v.status === 'draft'
              ? `Published v${v.version} at ${query.endpoint}`
              : `Rolled back to v${v.version}`) + planNote(published.plan_check),
          );
        },
        onError: report,
      },
    );
  const unpublish = () => {
    if (
      !window.confirm(
        `Stop serving ${query.endpoint}? Callers get 404 until a version is published again. Every version is kept.`,
      )
    )
      return;
    actions.unpublish.mutate(
      { etag },
      { onSuccess: () => toast(`${query.name} unpublished`), onError: report },
    );
  };
  const deleteVersion = () => {
    if (!window.confirm(`Delete version ${v.version} of ${query.name}?`)) return;
    actions.deleteVersion.mutate(
      { version: v.version, etag },
      { onSuccess: () => toast(`Deleted v${v.version} of ${query.name}`), onError: report },
    );
  };
  const deleteQuery = () => {
    if (
      !window.confirm(
        `Delete ${query.name}${query.versions.length > 1 ? ` and all ${query.versions.length} versions` : ''}?`,
      )
    )
      return;
    actions.deleteQuery.mutate(
      { etag },
      {
        onSuccess: () => {
          toast(`Deleted ${query.name}`);
          navigate('/queries');
        },
        onError: report,
      },
    );
  };

  const busy = actions.publish.isPending || actions.unpublish.isPending;
  const several = query.versions.length > 1;
  const entries: MenuEntry[] = [
    {
      label: 'Move…',
      title: `File this query under a collection (PATCH /api/v1/queries/${query.name})`,
      hidden: !writer,
      onSelect: () =>
        openDrawer({
          title: 'Move to a collection',
          kicker: query.name,
          content: <MoveForm query={query} etag={etag} />,
        }),
    },
    {
      label: 'Unpublish',
      title: `Stop serving ${query.endpoint} (POST /api/v1/queries/${query.name}/unpublish)`,
      hidden: !writer || v.status !== 'published',
      onSelect: unpublish,
    },
    'separator',
    {
      label: `Delete v${v.version}…`,
      title: `DELETE /api/v1/queries/${query.name}/versions/${v.version}`,
      danger: true,
      hidden: !writer || !several,
      onSelect: deleteVersion,
    },
    {
      label: several ? `Delete query (all ${query.versions.length} versions)…` : 'Delete query…',
      title: `DELETE /api/v1/queries/${query.name}`,
      danger: true,
      hidden: !writer,
      onSelect: deleteQuery,
    },
  ];
  return (
    <>
      {v.status !== 'published' && (
        <button
          hidden={!writer}
          type="button"
          className={v.status === 'draft' ? 'btn md primary' : 'btn md'}
          disabled={busy}
          title={`POST /api/v1/queries/${query.name}/publish`}
          onClick={publish}
        >
          {v.status === 'draft' ? `Publish v${v.version}` : `Roll back to v${v.version}`}
        </button>
      )}
      <button
        hidden={!writer}
        type="button"
        className="btn md"
        onClick={() =>
          openDrawer({
            title: 'New version',
            kicker: `${query.name} · from v${v.version}`,
            content: <QueryForm base={{ query, version: v, etag }} />,
          })
        }
      >
        New version
      </button>
      <MenuButton label="More actions: move, unpublish, delete" className="btn md icon" entries={entries}>
        <MoreIcon />
      </MenuButton>
    </>
  );
}
