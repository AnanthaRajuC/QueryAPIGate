import { Link } from 'react-router';

import { PageTitle } from '@/components/PageTitle';

import { DestinationForm } from './DestinationsPage';

// New destination, as a screen of its own (/destinations/new) - like New connection: where exports may write, and
// the credentials to write there, beside a summary, with a test before you create it. Editing one stays in the drawer.

export function NewDestinationPage() {
  return (
    <>
      <div className="page-head">
        <div className="titles">
          <Link to="/destinations" className="sub">
            ← Destinations
          </Link>
          <PageTitle>New destination</PageTitle>
          <span className="sub">
            A bucket prefix or a folder exports may write to, and how to sign in there.
          </span>
        </div>
      </div>
      <DestinationForm page />
    </>
  );
}
