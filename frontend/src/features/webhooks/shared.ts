import { useQuery } from '@tanstack/react-query';

import { api, unwrap } from '@/api/client';
import { useGate } from '@/app/data';

// What the Webhooks and Jobs screens share with their tests (ADR 0035).

export const EVENT_TYPES: [string, string][] = [
  ['query.run', 'a run of a saved query or ad-hoc SQL'],
  ['job.finished', 'an async job ended'],
  ['write_request.created', "an agent's write is waiting for approval (never its arguments)"],
  ['live.changed', "a live query's result changed (never its rows)"],
];

/** What New webhook opens filled in with, from the location state - an Events template's API, once saved. */
export interface WebhookPreset {
  name: string;
  types: string[];
  filters: Record<string, string>;
  description: string;
}

export function useWebhooks() {
  const gate = useGate('webhooks.read', 'webhooks');
  return useQuery({
    queryKey: ['webhooks'],
    queryFn: async () => {
      await gate.check();
      return unwrap(await api.GET('/api/v1/webhooks')).items;
    },
    enabled: gate.ready,
    retry: false,
  });
}

/** How a receiver checks a POST, in Python - what the secret is for, beside the secret shown once. */
export function verifySnippet() {
  return [
    'import base64, hashlib, hmac',
    '',
    "key = base64.b64decode(secret.removeprefix('whsec_'))",
    'signed = f\'{headers["webhook-id"]}.{headers["webhook-timestamp"]}.\'.encode() + body',
    'expected = base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode()',
    "ok = any(hmac.compare_digest(expected, s.split(',', 1)[1]) for s in headers['webhook-signature'].split())",
  ].join('\n');
}
