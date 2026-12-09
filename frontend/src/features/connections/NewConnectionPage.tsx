import { Link } from 'react-router';

import { PageTitle } from '@/components/PageTitle';

import { ConnectionForm } from './ConnectionsPage';

// New connection, as a screen of its own (/connections/new) - like New API key, New role and New API: the drawer had
// outgrown its width, more so for DuckDB with its files. Editing a connection stays in its drawer.

export function NewConnectionPage() {
  return (
    <>
      <div className="page-head">
        <div className="titles">
          <Link to="/connections" className="sub">
            ← Connections
          </Link>
          <PageTitle>New connection</PageTitle>
          <span className="sub">
            A database the gateway can query - saved queries and the API refer to it by its name.
          </span>
        </div>
      </div>
      <ConnectionForm page />
    </>
  );
}
