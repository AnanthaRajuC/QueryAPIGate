/** A side tab's icon: one path of plain geometry, stroked by .vtab-icon. */
export function PartIcon({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}
