import { Link } from 'react-router';

import { PageTitle } from '@/components/PageTitle';
import { useReturnTo } from '@/lib/returnTo';

import { DestinationForm } from './DestinationsPage';

// New destination, as a screen of its own (/destinations/new) - like New connection: where exports may write, and
// the credentials to write there, beside a summary, with a test before you create it. Editing one stays in the drawer.

export function NewDestinationPage() {
  const back = useReturnTo('/destinations', 'Destinations');
  return (
    <>
      <div className="page-head">
        <div className="titles">
          <Link to={back.path} className="sub">
            ← {back.label}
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
