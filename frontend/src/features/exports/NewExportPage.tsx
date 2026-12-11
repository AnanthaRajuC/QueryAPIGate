import { Link } from 'react-router';

import { PageTitle } from '@/components/PageTitle';

import { ExportForm } from './ExportsPage';

// New export, as a screen of its own (/exports/new) - like New connection and New CDC source: the export's fields in
// sections beside a summary of what each run will write. Editing one stays in the drawer.

export function NewExportPage() {
  return (
    <>
      <div className="page-head">
        <div className="titles">
          <Link to="/exports" className="sub">
            ← Exports
          </Link>
          <PageTitle>New export</PageTitle>
          <span className="sub">A saved query delivered as a file to a bucket or a folder.</span>
        </div>
      </div>
      <ExportForm page />
    </>
  );
}
