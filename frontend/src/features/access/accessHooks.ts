import { useQueryClient } from '@tanstack/react-query';

import { ApiError } from '@/api/client';
import { useFeedback } from '@/app/feedback';

// Shared by the key and role forms - the drawers (forms.tsx) and the New role screen.

export function useReportError() {
  const { showError } = useFeedback();
  return (error: unknown, what: string) => {
    if (error instanceof ApiError && error.code === 'precondition_failed') {
      showError(`This ${what} changed since you opened the form - close it, check it and try again.`, {
        status: 412,
      });
    } else if (error instanceof ApiError) {
      showError(error.message, { status: error.status });
    } else {
      showError((error as Error).message);
    }
  };
}

/** Everything that shows a key or role's grants or reach - refreshed after any change to one. */
export function useInvalidateAccess() {
  const client = useQueryClient();
  return () => {
    void client.invalidateQueries({ queryKey: ['apikeys'] });
    void client.invalidateQueries({ queryKey: ['roles'] });
    void client.invalidateQueries({ queryKey: ['collections'] });
  };
}
