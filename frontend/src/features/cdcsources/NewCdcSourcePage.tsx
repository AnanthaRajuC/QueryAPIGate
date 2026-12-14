import { Link } from 'react-router';

import { PageTitle } from '@/components/PageTitle';

import { LiveQueriesOff, SourceForm } from './CdcSourcesPage';

// New CDC source, as a screen of its own (/cdc-sources/new) - like New connection: the source's fields beside a
// summary and the sink lines Debezium Server will take; once created, its secret, shown here once. Editing one and
// rotating its secret stay in the drawer.

export function NewCdcSourcePage() {
  return (
    <>
      <div className="page-head">
        <div className="titles">
          <Link to="/cdc-sources" className="sub">
            ← CDC sources
          </Link>
          <PageTitle>New CDC source</PageTitle>
          <span className="sub">
            A Debezium Server that tells live queries what changed in a connection, signing each post with a
            secret.
          </span>
        </div>
      </div>
      <LiveQueriesOff />
      <SourceForm page />
    </>
  );
}
