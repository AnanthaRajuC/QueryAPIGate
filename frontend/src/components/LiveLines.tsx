import { useLayoutEffect, useState, type RefObject } from 'react';

// Lines between boxes, drawn once they're laid out, with dots running along a line while something travels it. The
// boxes are any elements in `host` with a data-node attribute (or the one `attr` names); a line names the two it
// joins. Shared by Home's data flow and a query's Flow Diagram tab.

export interface LiveEdge {
  id: string;
  from: string;
  to: string;
  /** Its thickness, 0 to 1: how much of the traffic it carries. */
  weight: number;
  /** Dots on it now: none when nothing travels it. */
  dots: number;
  tone?: 'idle' | 'warn' | 'bad';
}

type Box = { left: number; right: number; y: number };

/** Where `el` sits in `host`: by layout offsets, not getBoundingClientRect() - the Font size preference zooms the
 * page, and on-screen boxes are zoomed while the SVG's own coordinates are not. */
function placed(el: HTMLElement, host: HTMLElement): Box | null {
  let left = 0;
  let top = 0;
  let at: HTMLElement | null = el;
  while (at && at !== host) {
    left += at.offsetLeft;
    top += at.offsetTop;
    at = at.offsetParent as HTMLElement | null;
  }
  if (at !== host) return null;
  return { left, right: left + el.offsetWidth, y: top + el.offsetHeight / 2 };
}

const still = () =>
  typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

/** How long a dot takes from one end of a line to the other. */
const TRAVEL = 2.4;

export function LiveLines({
  host,
  edges,
  attr = 'node',
  level,
}: {
  host: RefObject<HTMLElement | null>;
  edges: LiveEdge[];
  /** The data attribute that names a box: data-node unless said. */
  attr?: string;
  /** A box its lines meet at another's height - a tall lane they pass through, at the height of where they go. */
  level?: Record<string, string>;
}) {
  const [layout, setLayout] = useState<{ w: number; h: number; boxes: Record<string, Box> }>({
    w: 0,
    h: 0,
    boxes: {},
  });
  const nodes = edges.map((e) => e.from + '>' + e.to).join('|');
  const levels = JSON.stringify(level ?? {});
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const measure = () => {
      const boxes: Record<string, Box> = {};
      el.querySelectorAll<HTMLElement>(`[data-${attr}]`).forEach((n) => {
        const box = placed(n, el);
        if (box) boxes[n.dataset[attr]!] = box;
      });
      for (const [id, other] of Object.entries(JSON.parse(levels) as Record<string, string>))
        if (boxes[id] && boxes[other]) boxes[id] = { ...boxes[id], y: boxes[other].y };
      setLayout({ w: el.scrollWidth, h: el.scrollHeight, boxes });
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [host, nodes, attr, levels]);
  const moving = !still();
  return (
    <svg className="live-lines" width={layout.w} height={layout.h} aria-hidden="true">
      {edges.map((e) => {
        const a = layout.boxes[e.from];
        const b = layout.boxes[e.to];
        if (!a || !b) return null;
        const bend = (b.left - a.right) / 2;
        const d = `M${a.right},${a.y} C${a.right + bend},${a.y} ${b.left - bend},${b.y} ${b.left},${b.y}`;
        const id = 'll-' + e.id.replace(/[^\w-]/g, '_');
        return (
          <g key={e.id} className={'live-line' + (e.tone ? ' ' + e.tone : '')}>
            <path id={id} d={d} strokeWidth={1.2 + 4.8 * Math.max(0, Math.min(1, e.weight))} />
            {moving &&
              Array.from({ length: e.dots }, (_, i) => (
                <circle key={i} r={2.6} className="live-dot-moving">
                  <animateMotion
                    dur={`${TRAVEL}s`}
                    begin={`-${((i * TRAVEL) / e.dots).toFixed(2)}s`}
                    repeatCount="indefinite"
                  >
                    <mpath href={'#' + id} />
                  </animateMotion>
                </circle>
              ))}
          </g>
        );
      })}
    </svg>
  );
}
