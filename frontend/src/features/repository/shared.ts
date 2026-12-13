import { ApiError } from '@/api/client';
import type { useFeedback } from '@/app/feedback';

// What the API Repository's forms share and aren't components: a collection's name rule, and how a failed save is
// shown (kept apart from forms.tsx so it stays a file of components).

export const COLLECTION_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export function reportError(showError: ReturnType<typeof useFeedback>['showError'], error: unknown) {
  if (error instanceof ApiError) {
    if (error.code === 'precondition_failed') {
      showError(
        'This query changed since you opened the form - close it, check the latest version and try again.',
        { status: 412 },
      );
      return;
    }
    showError(error.message, { status: error.status, errors: error.details });
    return;
  }
  showError((error as Error).message);
}
