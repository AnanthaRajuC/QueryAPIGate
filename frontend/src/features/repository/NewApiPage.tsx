import { Link, useSearchParams } from 'react-router';

import { PageTitle } from '@/components/PageTitle';

import { NewCollectionForm, QueryForm } from './forms';

// New API and New collection, as screens of their own (/queries/new/api, /queries/new/collection) - like New API key
// and New role: the drawer had outgrown its width. Under /queries, so the API Repository's tab stays lit, and two
// segments deep, so no saved query's name (never a "/") can be taken for them. `?connection=` and `?sql=` start a
// new API from them (the Access map's "New API on <table>").

function Head({ title, sub }: { title: string; sub: string }) {
  return (
    <div className="page-head">
      <div className="titles">
        <Link to="/queries" className="sub">
          ← API Repository
        </Link>
        <PageTitle>{title}</PageTitle>
        <span className="sub">{sub}</span>
      </div>
    </div>
  );
}

export function NewApiPage() {
  const [params] = useSearchParams();
  const connection = params.get('connection');
  return (
    <>
      <Head
        title="New API"
        sub="A saved query, served at GET /q/<name> with typed parameters. Save publishes it at once; Save as draft keeps it for later."
      />
      <QueryForm
        page
        starter={connection ? { connection, sql: params.get('sql') ?? undefined } : undefined}
      />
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
      <NewCollectionForm page />
    </>
  );
}
