import { useCallback, useEffect, useRef, useState } from 'react';

import {
  CallerLimitFields,
  MaskFields,
  NetworkFields,
  RateFields,
  ReachFields,
  WriteFields,
  type GrantState,
} from './grants';
import type { FormTab } from './newForm';

// The tabs of the New screens (newForm.tsx FormTabs): which one is shown, and the grants' tabs New API key and New role
// share. Apart from newForm.tsx, which exports components only.

/**
 * Which tab a New screen shows, and `reveal(fieldId)`: show the tab holding that field and focus it - a field left
 * blank on another tab, found when Create is pressed.
 */
export function useFormTabs(first: string) {
  const [tab, setTab] = useState(first);
  const pending = useRef<string | null>(null);
  useEffect(() => {
    if (!pending.current) return;
    document.getElementById(pending.current)?.focus();
    pending.current = null;
  });
  const reveal = useCallback((fieldId: string) => {
    const panel = document.getElementById(fieldId)?.closest<HTMLElement>('[data-form-tab]');
    const id = panel?.dataset.formTab;
    pending.current = fieldId;
    if (id) setTab(id);
    // the tab is already shown: nothing re-renders, so focus it now
    if (!id || (panel && !panel.hidden)) {
      document.getElementById(fieldId)?.focus();
      pending.current = null;
    }
  }, []);
  return { tab, setTab, reveal };
}

/** The grants of a new API key or role, as tabs: what it reaches, writes and tables, masking, limits, network. */
export function grantTabs(
  prefix: 'k' | 'r',
  state: GrantState,
  onChange: (next: GrantState) => void,
): FormTab[] {
  const props = { prefix, state, onChange };
  return [
    {
      id: 'reach',
      title: 'What it can reach',
      sub: 'A connection lets it run ad-hoc SQL there; a saved query or collection, only that.',
      body: <ReachFields {...props} />,
    },
    {
      id: 'writes',
      title: 'Writes and tables',
      sub: 'Writes are also capped by QUERYAPIGATE_ALLOW_WRITES.',
      body: <WriteFields {...props} />,
    },
    {
      id: 'masking',
      title: 'Masking',
      sub: 'What its results show of personal data.',
      body: <MaskFields {...props} />,
    },
    {
      id: 'limits',
      title: 'Limits',
      sub: 'Its own, within the server’s. Blank: none of its own.',
      body: (
        <>
          <RateFields {...props} />
          <CallerLimitFields {...props} />
        </>
      ),
    },
    { id: 'network', title: 'Network', body: <NetworkFields {...props} /> },
  ];
}
