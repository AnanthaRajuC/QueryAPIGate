import { Link } from 'react-router';

import { ExperimentalTag } from '@/components/Experimental';
import { PageTitle } from '@/components/PageTitle';
import { useReturnTo } from '@/lib/returnTo';

import { WebhookForm, WebhooksOff } from './WebhooksPage';

// New webhook, as a screen of its own (/webhooks/new) - like New CDC source: the webhook's fields in sections beside
// a summary of what its receiver will be sent; once created, its signing secret, shown here once. Editing one and
// rotating its secret stay in the drawer.

export function NewWebhookPage() {
  const back = useReturnTo('/webhooks', 'Webhooks');
  return (
    <>
      <div className="page-head">
        <div className="titles">
          <Link to={back.path} className="sub">
            ← {back.label}
          </Link>
          <PageTitle>New webhook</PageTitle>
          <span className="sub">
            <ExperimentalTag /> Events POSTed to one of your systems as they happen, each signed with a
            secret.
          </span>
        </div>
      </div>
      <WebhooksOff />
      <WebhookForm page />
    </>
  );
}
