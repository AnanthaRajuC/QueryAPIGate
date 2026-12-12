import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router';

import { api, unwrap } from '@/api/client';
import { useAllQueries, useCan, useCollections, useConnections } from '@/app/data';
import { useFeedback } from '@/app/feedback';
import { DEFAULT_WORKSPACE, getWorkspace } from '@/auth/workspace';

import { EXAMPLE_SCENARIOS } from '@/features/templates/templates';

import { ImportCollectionForm } from './ImportCollection';
import { QueryDetail } from './QueryDetail';
import { QueryList } from './QueryList';
import { PanelLeftIcon } from '@/components/icons';
import { PageTitle } from '@/components/PageTitle';
import { SectionActions } from '@/components/SectionActions';

// The "API Repository" screen: its actions on the section's tab row, a one-line note when the example APIs are loaded,
// and the split list | detail. The list can be put away to give the detail the width, and stays as the viewer left it.

const LIST_HIDDEN_KEY = 'queryapigate-ui-repo-list-hidden';

function readListHidden() {
  try {
    return localStorage.getItem(LIST_HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}

function saveListHidden(hidden: boolean) {
  try {
    localStorage.setItem(LIST_HIDDEN_KEY, hidden ? '1' : '0');
  } catch {
    // private window or blocked storage: it lasts until the page reloads
  }
}

export function RepositoryPage() {
  const can = useCan();
  const { name } = useParams();
  const navigate = useNavigate();
  const queries = useAllQueries();
  const { openDrawer } = useFeedback();
  const list = useMemo(() => queries.data ?? [], [queries.data]);
  const [listHidden, setListHidden] = useState(readListHidden);
  const showList = (show: boolean) => {
    setListHidden(!show);
    saveListHidden(!show);
  };

  // First visit: land on the first query of the first collection, as the classic screen does.
  useEffect(() => {
    if (name || !list.length) return;
    const ordered = [...list].sort((a, b) =>
      (a.collection ?? '￿') + a.name < (b.collection ?? '￿') + b.name ? -1 : 1,
    );
    navigate(`/queries/${encodeURIComponent(ordered[0]!.name)}`, { replace: true });
  }, [name, list, navigate]);

  return (
    <>
      <PageTitle tab>API Repository</PageTitle>
      <SectionActions>
        <button
          type="button"
          id="list-toggle"
          className={listHidden ? 'btn list-toggle' : 'btn list-toggle on'}
          title={
            listHidden
              ? 'Show the collections and APIs beside the API'
              : 'Hide the list, to give the API the width'
          }
          aria-expanded={!listHidden}
          aria-controls="queries-panel"
          onClick={() => showList(listHidden)}
        >
          <PanelLeftIcon />
          {listHidden ? 'Show collections' : 'Hide collections'}
        </button>
        <button
          hidden={!can('queries.write')}
          id="new-collection"
          type="button"
          className="btn"
          onClick={() => navigate('/queries/new/collection')}
        >
          New collection
        </button>
        <button
          hidden={!can('queries.write')}
          id="import-collection"
          type="button"
          className="btn"
          onClick={() =>
            openDrawer({
              title: 'Import collection',
              kicker: 'POST /api/v1/collections/import',
              content: <ImportCollectionForm />,
            })
          }
        >
          Import collection
        </button>
        <button
          hidden={!can('queries.write')}
          id="from-template"
          type="button"
          className="btn"
          onClick={() => navigate('/templates')}
        >
          From a template
        </button>
        <button
          hidden={!can('queries.write')}
          id="new-query"
          type="button"
          className="btn primary"
          onClick={() => navigate('/queries/new/api')}
        >
          New API
        </button>
      </SectionActions>
      <ExamplesStrip />
      <div className={listHidden ? 'split list-hidden' : 'split'}>
        {/* kept mounted while hidden, so it opens again on the same collection, filter and scroll */}
        <QueryList selected={name} hidden={listHidden} />
        <QueryDetail name={name} />
      </div>
    </>
  );
}

const SCENARIO_COUNT = EXAMPLE_SCENARIOS.length;
const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/** The examples are the server's - the default workspace's APIs and the example workspace beside them - so the line
 * about them is in `default` alone: in `example-stores` it would count default's queries over a list of its own. */
function ExamplesStrip() {
  const can = useCan();
  const client = useQueryClient();
  const { toast, showError } = useFeedback();
  const inDefault = getWorkspace() === DEFAULT_WORKSPACE;
  const examples = useQuery({
    queryKey: ['examples'],
    queryFn: async () => unwrap(await api.GET('/api/v1/examples')),
    retry: false,
    enabled: inDefault && can('examples.write'), // the server's: a server-wide role's to see
  });
  const collections = useCollections();
  const connections = useConnections();
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const st = examples.data;
  if (!inDefault || !st || (!st.loaded && !st.partial) || !can('examples.write'))
    return <div id="examples-strip" hidden />;

  const refreshAll = () => {
    client.invalidateQueries();
    void collections.refetch();
    void connections.refetch();
  };
  const load = async () => {
    try {
      unwrap(await api.POST('/api/v1/examples'));
      showError('');
      toast('Example APIs loaded');
      refreshAll();
    } catch (e) {
      showError((e as Error).message);
    }
  };
  const remove = async () => {
    if (
      !window.confirm(
        'Remove the example APIs? This deletes exactly the queries, roles, keys and connection marked “example”, the example workspace’s members, and the workspace itself if nothing else is in it — nothing else.',
      )
    )
      return;
    try {
      const res = unwrap(await api.DELETE('/api/v1/examples'));
      toast('Example APIs removed');
      if (res.keys_still_granted.length) {
        showError(
          'These keys were granted an example collection, which no longer exists, so that grant now reaches nothing: ' +
            res.keys_still_granted.join(', '),
        );
      }
      refreshAll();
    } catch (e) {
      showError((e as Error).message);
    }
  };
  const included = `Example APIs are loaded: ${plural(st.queries.length, 'query', 'queries')} in ${plural(
    st.collections.length,
    'collection',
  )}, ${plural(st.roles.length, 'role')} and an “examples” connection${
    st.workspace
      ? `, and the ${st.workspace.name} workspace with ${plural(st.workspace.members.length, 'member')}`
      : ''
  }. Removing them touches nothing else.`;
  return (
    <div id="examples-strip">
      <div className="examples-line">
        <span
          className="tag example"
          title="Installed by the example APIs — removing the examples removes it"
        >
          example
        </span>
        <span>
          {st.partial
            ? `Some of the example APIs are loaded: ${plural(st.scenarios.length, 'scenario')} of ${SCENARIO_COUNT}, ${plural(st.queries.length, 'query', 'queries')}.`
            : `Example data is loaded: ${plural(st.queries.length, 'query', 'queries')} in ${plural(
                st.collections.length,
                'collection',
              )}.`}
        </span>
        {!st.partial && (
          <button
            type="button"
            className="btn-text"
            aria-expanded={open}
            aria-controls={detailsId}
            onClick={() => setOpen((o) => !o)}
          >
            What’s included
          </button>
        )}
        {st.partial && (
          <button
            type="button"
            className="btn-text"
            title="Load every example scenario: what is there already stays as it is"
            onClick={load}
          >
            Load the rest
          </button>
        )}
        <button type="button" className="btn-text danger" onClick={remove}>
          Remove examples
        </button>
      </div>
      {!st.partial && (
        <p id={detailsId} className="examples-included" hidden={!open}>
          {included}
        </p>
      )}
    </div>
  );
}
