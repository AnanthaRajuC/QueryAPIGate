import { LOGOS } from './logos';

/** A brand's mark, in its colours - or, without one, the first letter of its name. */
export function Logo({ name, logo }: { name: string; logo?: string }) {
  const mark = logo ? LOGOS[logo] : undefined;
  if (!mark) {
    return (
      <span className="ig-logo letter" aria-hidden="true">
        {name[0]}
      </span>
    );
  }
  const { path, color, tile, viewBox = '0 0 24 24', weight, evenOdd } = mark;
  return (
    <span
      className="ig-logo"
      aria-hidden="true"
      style={{ color: color && `light-dark(${color[0]}, ${color[1]})`, background: tile }}
    >
      <svg viewBox={viewBox}>
        <path
          d={path}
          fillRule={evenOdd ? 'evenodd' : undefined}
          stroke={weight ? 'currentColor' : undefined}
          strokeWidth={weight}
        />
      </svg>
    </span>
  );
}
