import { useEffect, useId, useRef } from 'react';
import { Link } from 'react-router';

import { ApiError } from '@/api/client';
import { useApiKeys, useRoles } from '@/app/data';
import { Loading } from '@/app/feedback';

import { useQueryDetail, type Query, type QueryVersion } from './api';
import { FlowTab } from './flow';
import { queryReach } from './reach';

// An API's Flow Diagram tab in a popup - the API Catalog's Details column opens it, so a row's flow can be read without
// leaving the table. The same FlowTab the API Repository shows, at the version that is served (the newest draft for
// an API never published), without full view - though, as in full view, the board takes the popup's height, its
// numbers in the Inspector. Esc, the backdrop and × close it; focus goes back to what opened it.

export function FlowPopup({ name, onClose }: { name: string; onClose: () => void }) {
  const titleId = useId();
  const close = useRef<HTMLButtonElement>(null);
  const detail = useQueryDetail(name);
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    close.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      opener?.focus();
    };
  }, [onClose]);
  const query = detail.data?.data;
  // the version that is served - the newest draft for an API never published
  const v = query
    ? (query.versions.find((x) => x.version === query.published_version) ??
      query.versions[query.versions.length - 1])
    : undefined;

  // one slim row of a head, and the board given the rest of the screen (FlowTab's inPopup: as in full view)
  return (
    <>
      <div className="backdrop" onClick={onClose} />
      <div className="flow-popup" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="flow-popup-head">
          <span className="kicker">Flow</span>
          <h3 id={titleId}>{name}</h3>
          {query && v && (
            <span className="hint">
              Version {v.version}
              {query.published_version === v.version ? ', the one served' : ', a draft - never published'}
            </span>
          )}
          <span className="spacer" />
          <Link className="btn sm" to={`/queries/${encodeURIComponent(name)}`} state={{ tab: 'flow' }}>
            Open in API Repository
          </Link>
          <button ref={close} type="button" className="btn ghost icon" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="flow-popup-body">
          {detail.isPending ? (
            <Loading />
          ) : detail.isError ? (
            <div className="hint">
              {detail.error instanceof ApiError && detail.error.code === 'query_not_found'
                ? `There is no saved query named “${name}”.`
                : detail.error.message}
            </div>
          ) : (
            query && v && <PopupFlow query={query} v={v} />
          )}
        </div>
      </div>
    </>
  );
}

function PopupFlow({ query, v }: { query: Query; v: QueryVersion }) {
  const keys = useApiKeys();
  const roles = useRoles();
  const reach = queryReach(
    keys.data ?? {},
    roles.data ?? {},
    query.name,
    query.collection,
    v.connection_name,
  );
  return (
    <FlowTab query={query} v={v} reach={reach} keys={keys.data ?? {}} roles={roles.data ?? {}} inPopup />
  );
}
