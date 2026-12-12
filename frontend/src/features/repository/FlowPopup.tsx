import { useEffect, useId, useRef } from 'react';
import { Link } from 'react-router';

import { ApiError } from '@/api/client';
import { useApiKeys, useRoles } from '@/app/data';
import { Loading } from '@/app/feedback';

import { useQueryDetail } from './api';
import { FlowTab } from './flow';
import { queryReach } from './reach';

// An API's Flow tab in a popup - the API Catalog's Details column opens it, so a row's flow can be read without
// leaving the table. The same FlowTab the API Repository shows, at the version that is served (the newest draft for
// an API never published), without full view. Esc, the backdrop and × close it; focus goes back to what opened it.

export function FlowPopup({ name, onClose }: { name: string; onClose: () => void }) {
  const titleId = useId();
  const close = useRef<HTMLButtonElement>(null);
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

  return (
    <>
      <div className="backdrop" onClick={onClose} />
      <div className="flow-popup" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="drawer-head">
          <div>
            <div className="kicker">Flow</div>
            <h3 id={titleId}>{name}</h3>
          </div>
          <span className="spacer" />
          <Link className="btn" to={`/queries/${encodeURIComponent(name)}`} state={{ tab: 'flow' }}>
            Open in API Repository
          </Link>
          <button ref={close} type="button" className="btn ghost icon" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="flow-popup-body">
          <PopupFlow name={name} />
        </div>
      </div>
    </>
  );
}

function PopupFlow({ name }: { name: string }) {
  const detail = useQueryDetail(name);
  const keys = useApiKeys();
  const roles = useRoles();
  if (detail.isPending) return <Loading />;
  if (detail.isError)
    return (
      <div className="hint">
        {detail.error instanceof ApiError && detail.error.code === 'query_not_found'
          ? `There is no saved query named “${name}”.`
          : detail.error.message}
      </div>
    );
  const query = detail.data.data;
  const v =
    query.versions.find((x) => x.version === query.published_version) ??
    query.versions[query.versions.length - 1]!;
  const reach = queryReach(
    keys.data ?? {},
    roles.data ?? {},
    query.name,
    query.collection,
    v.connection_name,
  );
  return (
    <>
      <p className="hint flow-popup-version">
        Version {v.version}
        {query.published_version === v.version ? ', the one served' : ', a draft - never published'}
      </p>
      <FlowTab query={query} v={v} reach={reach} keys={keys.data ?? {}} roles={roles.data ?? {}} inPopup />
    </>
  );
}
