import { setFlowFull } from '@/lib/flowFull';

/** The button that puts a query's tab in full view and back (lib/flowFull.ts): `what` the tab shows, in its hint. */
export function FullViewButton({ full, what }: { full: boolean; what: string }) {
  return (
    <button
      type="button"
      className="btn icon ghost flow-full-toggle"
      aria-pressed={full}
      aria-label={full ? 'Exit full view' : 'Full view'}
      title={
        full ? 'Exit full view (Esc)' : `Full view: hide the sidebar and the details above, to see ${what}`
      }
      onClick={() => setFlowFull(!full)}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path
          d={full ? 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5' : 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5'}
        />
      </svg>
    </button>
  );
}
