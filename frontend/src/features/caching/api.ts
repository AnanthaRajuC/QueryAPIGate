import { useQuery } from '@tanstack/react-query';

import { api, unwrap, type Schemas } from '@/api/client';

// What the response cache holds now (GET /api/v1/cache/entries): the Caching screen lists all of it, a query's Cache
// tab its own.

export type CacheEntry = Schemas['CacheEntryList']['items'][number];

export function useCacheEntries(enabled = true) {
  return useQuery({
    queryKey: ['cache', 'entries'],
    queryFn: async () => unwrap(await api.GET('/api/v1/cache/entries')).items,
    retry: false,
    enabled,
  });
}
