import { Link, useLocation, useSearchParams } from 'react-router';

import { PageTitle } from '@/components/PageTitle';

import { QueryForm, type QueryStarter } from './forms';
import { NewCollectionForm } from './NewCollection';

// New API and New collection, as screens of their own (/queries/new/api, /queries/new/collection) - like New API key
// and New role: the drawer had outgrown its width. Under /queries, so the API Repository's tab stays lit, and two
// segments deep, so no saved query's name (never a "/") can be taken for them. `?connection=` and `?sql=` start a
// new API from them (the Access map's "New API on <table>"); API Designer's Save as API passes a whole starter in
// the navigation's state - its parameters and masking don't fit a link.

function Head({
  title,
  sub,
  back,
  backLabel,
}: {
  title: string;
  sub: string;
  back?: string;
  backLabel?: string;
}) {
  return (
    <div className="page-head">
      <div className="titles">
        <Link to={back ?? '/queries'} className="sub">
          {'← ' + (backLabel ?? (back === '/designer' ? 'API Designer' : 'API Repository'))}
        </Link>
        <PageTitle>{title}</PageTitle>
        <span className="sub">{sub}</span>
      </div>
    </div>
  );
}

export function NewApiPage() {
  const [params] = useSearchParams();
  const location = useLocation();
  const connection = params.get('connection');
  const starter =
    (location.state as { starter?: QueryStarter } | null)?.starter ??
    (connection ? { connection, sql: params.get('sql') ?? undefined } : undefined);
  return (
    <>
      <Head
        title="New API"
        sub="A saved query, served at GET /q/<name> with typed parameters. Save publishes it at once; Save as draft keeps it for later."
        back={starter?.back}
        backLabel={starter?.backLabel}
      />
      <QueryForm page starter={starter} key={location.key} />
    </>
  );
}

export function NewCollectionPage() {
  return (
    <>
      <Head
        title="New collection"
        sub="A group of saved queries: grant a key the collection, and it can call every query in it."
      />
      <NewCollectionForm />
    </>
  );
}
