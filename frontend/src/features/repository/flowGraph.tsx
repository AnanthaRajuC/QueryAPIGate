import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { Link } from 'react-router';

import { LiveLines, type LiveEdge } from '@/components/LiveLines';

import { laneCount, laneKey, type FlowLane, type FlowNode } from './flowModel';
import { PASS_THROUGH } from './traffic';

// The Flow Diagram tab's canvas: its lanes left to right on a board that zooms - every box the same size, a coloured rail for
// its lane, the lines between them drawn from the layout (curves, dashed where a line is a copy or leads from
// something that's off, a word on a few: "off", the cache's time, the database's kind), and the live runs over them
// (LiveLines). A click on a box selects it: the Inspector beside the board says what it is, its numbers, the settings
// and figures other screens show of it (its facts: limits, grants, the endpoint, the connection...), what it joins,
// and links to the screen that changes it. With nothing selected, the Inspector holds the tab's overview.

/** The board's measures, in its own pixels (before zoom). */
const W = 200;
const H = 94;
const GAP_X = 64;
const GAP_Y = 14;
const HEAD = 40;
const GROUP = 22;
const PAD = 24;
const MIN_ZOOM = 0.4;
const MAX_ZOOM = 1.6;
// full view: the space kept below the board (the card's padding and the page's), the least height it takes, and the
// most a flow is enlarged to fill it
const FULL_BELOW = 36;
const FULL_MIN_HEIGHT = 360;
const FULL_MAX_FIT = 1.25;
const MAX_GAP_Y = 120;

type Spot = { x: number; y: number };
/** The part of the board in view: its scroll position and size, in screen pixels. */
type View = { left: number; top: number; w: number; h: number };

// the Inspector hidden to a rail and the minimap folded: each kept on this browser
const INSPECTOR_HIDDEN_KEY = 'queryapigate-ui-flow-inspector-hidden';
const MINIMAP_HIDDEN_KEY = 'queryapigate-ui-flow-minimap-hidden';
// the minimap's largest size, in screen pixels
const MINI_W = 180;
const MINI_H = 110;

function readHidden(key: string) {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function saveHidden(key: string, hidden: boolean) {
  try {
    localStorage.setItem(key, hidden ? '1' : '0');
  } catch {
    // private window or blocked storage: it lasts until the page reloads
  }
}
type Edge = { id: string; d: string; copy: boolean; off: boolean; label?: string; mx: number; my: number };

/** Where every lane, group and box sits, and the board's size: lanes side by side, each one's boxes centred on the
 * tallest. */
/** `fill`: the height the board takes (full view) - the lanes are centred in it, their headings at its top. */
function layout(lanes: FlowLane[], gapY = GAP_Y, fill = 0) {
  const cols = lanes.map((lane) => {
    const runs: { group?: string; top: number; nodes: { node: FlowNode; top: number }[] }[] = [];
    let y = 0;
    for (const node of lane.nodes) {
      let run = runs[runs.length - 1];
      if (!run || run.group !== node.group) {
        if (run) y += node.group ? 6 : 0;
        run = { group: node.group, top: y, nodes: [] };
        runs.push(run);
        if (node.group) y += GROUP;
      }
      run.nodes.push({ node, top: y - run.top });
      y += H + gapY;
    }
    return { runs, height: Math.max(0, y - gapY) };
  });
  const tallest = Math.max(H, fill - HEAD - PAD, ...cols.map((c) => c.height));
  const spots: Record<string, Spot> = {};
  const placed = cols.map((c, i) => {
    const x = PAD + i * (W + GAP_X);
    const top = HEAD + (tallest - c.height) / 2;
    for (const run of c.runs) for (const n of run.nodes) spots[n.node.id] = { x, y: top + run.top + n.top };
    return { x, top, runs: c.runs };
  });
  return {
    placed,
    spots,
    width: PAD * 2 + lanes.length * W + Math.max(0, lanes.length - 1) * GAP_X,
    height: HEAD + tallest + PAD,
    middle: HEAD + tallest / 2,
  };
}

function curve(x1: number, y1: number, x2: number, y2: number) {
  const bend = (x2 - x1) / 2;
  return {
    d: `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`,
    mx: (x1 + x2) / 2,
    my: (y1 + y2) / 2,
  };
}

/** The lines, and who each box is joined to. Between two lanes: a line per `from` where the second draws its own; a
 * line from each box to each where either lane has one box; otherwise every box of one meets at a point midway,
 * which fans out to every box of the next. */
function edgesOf(lanes: FlowLane[], spots: Record<string, Spot>, middle: number) {
  const edges: Edge[] = [];
  const near: Record<string, Set<string>> = {};
  const join = (a: string, b: string) => {
    (near[a] ??= new Set()).add(b);
    (near[b] ??= new Set()).add(a);
  };
  const muted = (n: FlowNode) => n.tone === 'muted';
  const line = (id: string, from: Spot, to: Spot, o: Partial<Edge> = {}) => {
    const c = curve(from.x, from.y, to.x, to.y);
    edges.push({ id, copy: false, off: false, ...c, ...o });
  };
  const out = (n: FlowNode) => ({ x: spots[n.id]!.x + W, y: spots[n.id]!.y + H / 2 });
  const into = (n: FlowNode) => ({ x: spots[n.id]!.x, y: spots[n.id]!.y + H / 2 });
  for (let i = 0; i < lanes.length - 1; i++) {
    const a = lanes[i]!;
    const b = lanes[i + 1]!;
    if (b.ownLines) {
      for (const n of b.nodes)
        for (const f of n.from ?? []) {
          const src = a.nodes.find((x) => x.id === f.id);
          if (!src) continue;
          join(src.id, n.id);
          line(`${src.id}>${n.id}`, out(src), into(n), {
            copy: Boolean(f.copy),
            off: muted(src) || muted(n),
            label: n.into,
          });
        }
      continue;
    }
    if (a.nodes.length === 1 || b.nodes.length === 1) {
      for (const s of a.nodes)
        for (const t of b.nodes) {
          join(s.id, t.id);
          line(`${s.id}>${t.id}`, out(s), into(t), {
            off: muted(s) || muted(t),
            label: muted(s) && laneKey(a.title) === 'applies' ? 'off' : t.into,
          });
        }
      continue;
    }
    const hub = { x: spots[a.nodes[0]!.id]!.x + W + GAP_X / 2, y: middle };
    for (const s of a.nodes) {
      for (const t of b.nodes) join(s.id, t.id);
      line(`${s.id}>hub${i}`, out(s), hub, {
        off: muted(s),
        label: muted(s) && laneKey(a.title) === 'applies' ? 'off' : undefined,
      });
    }
    for (const t of b.nodes) line(`hub${i}>${t.id}`, hub, into(t), { off: muted(t), label: t.into });
  }
  return { edges, near };
}

/** Line icons (24 x 24, stroked): each box's by what it is, each lane's by what it holds. */
const ICONS: Record<string, string> = {
  // a panel on the right, an arrow out of it (hide) or into it (show)
  panelClose: 'M4 4h16v16H4zM15 4v16M7 9l3 3-3 3',
  panelOpen: 'M4 4h16v16H4zM15 4v16M10 9l-3 3 3 3',
  users:
    'M16 19v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.5 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6M21 19v-1a4 4 0 0 0-3-3.9M15.5 4.1a3 3 0 0 1 0 5.8',
  user: 'M19 20v-1.5a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4V20M12 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7',
  key: 'M14.5 9.5a4 4 0 1 0-1.2 2.9L20 19M17 16l2-2M15 14l1.5-1.5',
  bot: 'M12 4v3M6 8h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2M9 13h.01M15 13h.01',
  terminal: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1M7 10l3 2-3 2M12 15h4',
  globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18',
  plug: 'M9 3v5M15 3v5M7 8h10v3a5 5 0 0 1-10 0zM12 16v5',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18M12 7v5l3 2',
  pause: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18M10 9v6M14 9v6',
  lock: 'M6 11h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1M8 11V8a4 4 0 0 1 8 0v3',
  gauge: 'M4.5 17a8.5 8.5 0 1 1 15 0M12 13l3.5-4',
  pin: 'M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11M12 12.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5',
  eyeOff:
    'M3 3l18 18M10.6 6.1A9.5 9.5 0 0 1 21 12a12 12 0 0 1-2.4 3.2M6.6 6.6A12 12 0 0 0 3 12s3.5 6 9 6a8.8 8.8 0 0 0 4.4-1.2M9.9 9.9a3 3 0 0 0 4.2 4.2',
  bolt: 'M13 3 5 13.5h6L10 21l8-10.5h-6z',
  rows: 'M4 6h16M4 12h16M4 18h9M17 16v5M15 19l2 2 2-2',
  pencil: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4',
  code: 'M9 8l-4 4 4 4M15 8l4 4-4 4',
  database:
    'M12 8c4.4 0 8-1.3 8-3s-3.6-3-8-3-8 1.3-8 3 3.6 3 8 3M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
  layers: 'M12 3 3 8l9 5 9-5zM3 13l9 5 9-5',
  table: 'M4 4h16v16H4zM4 10h16M10 10v10',
  send: 'M21 3 10 14M21 3l-7 18-4-7-7-4z',
  login: 'M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 16l4-4-4-4M14 12H4',
  shield: 'M12 3 5 6v6c0 4.4 3 7.6 7 9 4-1.4 7-4.6 7-9V6z',
};
const NODE_ICON: [string, string][] = [
  ['role:', 'users'],
  ['key:', 'key'],
  ['signed-in', 'user'],
  ['agents', 'bot'],
  ['admins', 'terminal'],
  ['unpublished', 'pause'],
  ['rest', 'globe'],
  ['mcp', 'plug'],
  ['export:', 'clock'],
  ['auth', 'lock'],
  ['rate', 'gauge'],
  ['ips', 'pin'],
  ['mask', 'eyeOff'],
  ['cache', 'bolt'],
  ['limits', 'rows'],
  ['writes', 'pencil'],
  ['query', 'code'],
  ['conn', 'database'],
  ['db:', 'layers'],
  ['table:', 'table'],
  ['dest:', 'send'],
];
const LANE_ICON: Record<string, string> = {
  roles: 'users',
  callers: 'users',
  ways: 'login',
  applies: 'shield',
  api: 'code',
  cache: 'bolt',
  db: 'database',
  tables: 'table',
};

export function Icon({ name }: { name: string | undefined }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={ICONS[name ?? ''] ?? ICONS.code} />
    </svg>
  );
}

const nodeIcon = (id: string) => NODE_ICON.find(([prefix]) => id.startsWith(prefix))?.[1];

/** The screen a box's link opens, by its path. */
const SCREENS: [string, string][] = [
  ['/api-keys', 'API Keys'],
  ['/roles', 'Roles'],
  ['/mcp', 'MCP server'],
  ['/exports', 'Exports'],
  ['/destinations', 'Destinations'],
  ['/approvals', 'Approvals'],
  ['/caching', 'Caching'],
  ['/connections', 'Connections'],
  ['/agents', 'Agents'],
  ['/administrators', 'Administrators'],
];
const screenOf = (to: string) => SCREENS.find(([p]) => to.startsWith(p))?.[1] ?? 'its screen';

function FlowBox({
  node,
  lane,
  top,
  selected,
  onSelect,
}: {
  node: FlowNode;
  lane: string;
  top: number;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const cls = [
    'flow-node',
    node.tone,
    lane === 'applies' && node.tone !== 'muted' ? 'on' : '',
    selected ? 'selected' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <button
      type="button"
      className={cls}
      data-id={node.id}
      aria-pressed={selected}
      title={node.hint}
      style={{ top }}
      onClick={(e) => {
        e.stopPropagation();
        onSelect(node.id);
      }}
    >
      <span className="fg-rail" aria-hidden="true" />
      <span className="fg-head">
        <span className="flow-icon">
          <Icon name={nodeIcon(node.id)} />
        </span>
        <span className="fg-names">
          <span className="flow-title">{node.title}</span>
          <span className="flow-kicker">{node.kicker}</span>
        </span>
      </span>
      <span className="fg-foot">
        {node.stat ? <span className={'flow-stat' + (node.statWarn ? ' warn' : '')}>{node.stat}</span> : null}
        {node.detail ? <span className="flow-detail">{node.detail}</span> : null}
      </span>
    </button>
  );
}

export function FlowGraph({
  lanes,
  label,
  traffic,
  overview,
  full,
  tools,
}: {
  lanes: FlowLane[];
  label: string;
  traffic: LiveEdge[];
  /** The Inspector with nothing selected: the tab's numbers and how to read the board. */
  overview: ReactNode;
  /** Full view: the board fits again when it starts or ends. */
  full: boolean;
  /** More controls at the end of the board's toolbar (full view: Live, and leaving full view). */
  tools?: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  // the zoom, until the viewer zooms: in full view the board takes the rest of the screen's height and the flow is
  // fitted to it, both ways (at least 60%: wider boards scroll), and centred; otherwise it's fitted to the width, at
  // least 90%. Full view starting or ending fits it again.
  const [room, setRoom] = useState({ w: 0, h: 0 });
  const [manual, setManual] = useState<number | null>(null);
  const [seenFull, setSeenFull] = useState(full);
  if (seenFull !== full) {
    setSeenFull(full);
    setManual(null);
  }
  const [grid, setGrid] = useState(true);
  const [picked, setPicked] = useState<string | null>(null);
  const [inspectorHidden, setInspectorHidden] = useState(() => readHidden(INSPECTOR_HIDDEN_KEY));
  const [miniHidden, setMiniHidden] = useState(() => readHidden(MINIMAP_HIDDEN_KEY));
  const [view, setView] = useState<View>({ left: 0, top: 0, w: 0, h: 0 });
  const toggleInspector = (hidden: boolean) => {
    setInspectorHidden(hidden);
    saveHidden(INSPECTOR_HIDDEN_KEY, hidden);
  };
  const toggleMini = (hidden: boolean) => {
    setMiniHidden(hidden);
    saveHidden(MINIMAP_HIDDEN_KEY, hidden);
  };
  const base = layout(lanes);
  const all = lanes.flatMap((l) => l.nodes.map((n) => ({ node: n, lane: l })));
  const chosen = all.find((x) => x.node.id === picked) ?? null;

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      // the height left below the board's top, in CSS pixels (the font size setting zooms the page)
      const box = el.getBoundingClientRect();
      const ratio = el.offsetWidth ? box.width / el.offsetWidth : 1;
      setRoom({ w: el.clientWidth, h: Math.floor((window.innerHeight - box.top) / ratio) - FULL_BELOW });
      setView(viewOf(el));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    observer.observe(document.body);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);
  const clamp = (s: number) => Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, s)) * 100) / 100;
  const canvasHeight = full ? Math.max(FULL_MIN_HEIGHT, room.h) : 0;
  const fitW = (room.w - 16) / base.width;
  const fitted = !room.w
    ? 1
    : full
      ? clamp(Math.min(FULL_MAX_FIT, fitW, (canvasHeight - 18) / base.height))
      : clamp(Math.min(1, fitW));
  const scale = manual ?? Math.max(full ? 0.6 : 0.9, fitted);
  // in full view, a flow wider than it is tall spreads its boxes down the height it would leave empty
  const gaps = Math.max(0, ...lanes.map((l) => l.nodes.length - 1));
  const spread =
    full && gaps && room.w
      ? Math.min(MAX_GAP_Y - GAP_Y, Math.max(0, ((canvasHeight - 18) / scale - base.height) / gaps))
      : 0;
  const { placed, spots, width, height, middle } =
    full && room.w ? layout(lanes, GAP_Y + spread, (canvasHeight - 18) / scale) : base;
  const { edges, near } = edgesOf(lanes, spots, middle);
  // the flow centred across the room it doesn't fill
  const offX = Math.max(0, Math.floor((room.w - width * scale) / 2));
  const zoom = (by: number) => setManual(clamp(scale + by));
  const deselect = (e: MouseEvent) => {
    if (!(e.target as HTMLElement).closest('.flow-node')) setPicked(null);
  };

  // the minimap: a click or a drag on it brings that part of the board to the middle of the view
  const goTo = (wx: number, wy: number) => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ left: wx * scale + offX - el.clientWidth / 2, top: wy * scale - el.clientHeight / 2 });
    setView(viewOf(el));
  };

  return (
    <div className={'fg' + (inspectorHidden ? ' inspector-hidden' : '')}>
      <div className="fg-main">
        <div
          className={'fg-canvas' + (grid ? ' grid' : '')}
          ref={scroller}
          style={{ height: full ? canvasHeight : Math.round(height * scale) + 16 }}
          onClick={deselect}
          onScroll={(e) => setView(viewOf(e.currentTarget))}
        >
          <div className="fg-sizer" style={{ width: width * scale + 2 * offX, height: height * scale }}>
            <div
              className="fg-world"
              ref={world}
              role="group"
              aria-label={label}
              style={{ left: offX, width, height, transform: `scale(${scale})` }}
            >
              <svg className="flow-lines" width={width} height={height} aria-hidden="true">
                {edges.map((e) => (
                  <path
                    key={e.id}
                    d={e.d}
                    className={
                      [e.copy ? 'copy' : '', e.off ? 'off' : ''].filter(Boolean).join(' ') || undefined
                    }
                  />
                ))}
              </svg>
              <LiveLines host={world} edges={traffic} attr="id" level={PASS_THROUGH} />
              {placed.map((col, i) => {
                const lane = lanes[i]!;
                const key = laneKey(lane.title);
                const count = laneCount(lane);
                return (
                  <section
                    key={lane.title}
                    className={`fg-lane fg-c-${key}`}
                    aria-label={lane.title}
                    data-id={key === 'applies' ? 'applies' : undefined}
                    style={{ left: col.x, width: W, height } as CSSProperties}
                  >
                    <h3>
                      <i className="fg-swatch" aria-hidden="true" />
                      <Icon name={LANE_ICON[key]} />
                      <span>{lane.title}</span>
                      {count ? <span className="flow-count">· {count}</span> : null}
                    </h3>
                    {col.runs.map((run, r) => {
                      const boxes = run.nodes.map((n) => (
                        <FlowBox
                          key={n.node.id}
                          node={n.node}
                          lane={key}
                          top={n.top}
                          selected={picked === n.node.id}
                          onSelect={setPicked}
                        />
                      ));
                      return run.group ? (
                        <div
                          key={run.group}
                          className="fg-group"
                          role="group"
                          aria-label={run.group}
                          style={{ top: col.top + run.top }}
                        >
                          <h4>{run.group}</h4>
                          {boxes}
                        </div>
                      ) : (
                        <div key={'run' + r} className="fg-group" style={{ top: col.top + run.top }}>
                          {boxes}
                        </div>
                      );
                    })}
                  </section>
                );
              })}
              {edges
                .filter((e) => e.label)
                .map((e) => (
                  <span
                    key={'l' + e.id}
                    className={'fg-edge-label' + (e.off ? ' off' : '')}
                    style={{ left: e.mx, top: e.my }}
                    aria-hidden="true"
                  >
                    {e.label}
                  </span>
                ))}
            </div>
          </div>
        </div>
        <Minimap
          lanes={lanes}
          spots={spots}
          width={width}
          height={height}
          scale={scale}
          offX={offX}
          view={view}
          picked={picked}
          hidden={miniHidden}
          onHidden={toggleMini}
          onGo={goTo}
        />
        <div className="fg-tools" role="toolbar" aria-label="Board">
          <button type="button" aria-label="Zoom out" onClick={() => zoom(-0.1)}>
            −
          </button>
          <span className="fg-zoom" aria-live="polite">
            {Math.round(scale * 100)}%
          </span>
          <button type="button" aria-label="Zoom in" onClick={() => zoom(0.1)}>
            +
          </button>
          <span className="fg-sep" />
          <button type="button" onClick={() => setManual(fitted)} title="Fit the whole flow in view">
            Fit
          </button>
          <button
            type="button"
            aria-pressed={grid}
            onClick={() => setGrid((g) => !g)}
            title="Dots behind the boxes"
          >
            Grid
          </button>
          {tools ? (
            <>
              <span className="fg-sep" />
              {tools}
            </>
          ) : null}
        </div>
      </div>
      {inspectorHidden ? (
        <aside
          className="fg-inspector hidden"
          aria-label="Inspector"
          style={full ? { height: canvasHeight, maxHeight: canvasHeight } : undefined}
        >
          <button
            type="button"
            className="fg-rail-open"
            aria-expanded={false}
            aria-label={chosen ? `Show the Inspector: ${chosen.node.title} is picked` : 'Show the Inspector'}
            title="Show the Inspector"
            onClick={() => toggleInspector(false)}
          >
            <Icon name="panelOpen" />
            <span className="fg-rail-label">Inspector</span>
            {chosen ? <i className="fg-rail-dot" aria-hidden="true" /> : null}
          </button>
        </aside>
      ) : (
        <aside
          className="fg-inspector"
          aria-label="Inspector"
          style={full ? { maxHeight: canvasHeight } : undefined}
        >
          <div className="fg-inspector-head">
            <h3>Inspector</h3>
            <span className="fg-tag">{chosen ? chosen.lane.title : 'Flow'}</span>
            {chosen ? (
              <button
                type="button"
                className="btn ghost icon"
                aria-label="Clear the selection"
                onClick={() => setPicked(null)}
              >
                ×
              </button>
            ) : null}
            <button
              type="button"
              className="btn ghost icon fg-hide"
              aria-expanded={true}
              aria-label="Hide the Inspector"
              title="Hide the Inspector, to give the board its room"
              onClick={() => toggleInspector(true)}
            >
              <Icon name="panelClose" />
            </button>
          </div>
          {chosen ? (
            <Inspected
              node={chosen.node}
              lane={chosen.lane.title}
              near={[...(near[chosen.node.id] ?? [])]
                .map((id) => all.find((x) => x.node.id === id))
                .filter((x): x is (typeof all)[number] => Boolean(x))}
              onSelect={setPicked}
            />
          ) : (
            <div className="fg-inspector-body">{overview}</div>
          )}
        </aside>
      )}
    </div>
  );
}

function viewOf(el: HTMLElement): View {
  return { left: el.scrollLeft, top: el.scrollTop, w: el.clientWidth, h: el.clientHeight };
}

/** The whole board small, each box in its lane's colour, the part in view framed: a click or a drag moves the view. */
function Minimap({
  lanes,
  spots,
  width,
  height,
  scale,
  offX,
  view,
  picked,
  hidden,
  onHidden,
  onGo,
}: {
  lanes: FlowLane[];
  spots: Record<string, Spot>;
  width: number;
  height: number;
  scale: number;
  offX: number;
  view: View;
  picked: string | null;
  hidden: boolean;
  onHidden: (hidden: boolean) => void;
  onGo: (wx: number, wy: number) => void;
}) {
  const k = Math.min(MINI_W / width, MINI_H / height);
  // the view, in the board's own pixels, kept inside it
  const vx = Math.max(0, (view.left - offX) / scale);
  const vy = Math.max(0, view.top / scale);
  const vw = Math.min(width - vx, view.w / scale);
  const vh = Math.min(height - vy, view.h / scale);
  const go = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (!box.width || !box.height) return;
    onGo(((e.clientX - box.left) / box.width) * width, ((e.clientY - box.top) / box.height) * height);
  };
  return (
    <div className={'fg-mini' + (hidden ? ' hidden' : '')}>
      <div className="fg-mini-head">
        <span>Minimap</span>
        <button
          type="button"
          aria-expanded={!hidden}
          aria-label={hidden ? 'Show the minimap' : 'Hide the minimap'}
          onClick={() => onHidden(!hidden)}
        >
          {hidden ? '+' : '−'}
        </button>
      </div>
      {hidden ? null : (
        <svg
          viewBox={`0 0 ${width} ${height}`}
          width={Math.round(width * k)}
          height={Math.round(height * k)}
          role="img"
          aria-label="The whole flow, the part in view framed: click or drag to move the view"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture?.(e.pointerId);
            go(e);
          }}
          onPointerMove={(e) => {
            if (e.buttons & 1) go(e);
          }}
        >
          {lanes.map((lane) => {
            const key = laneKey(lane.title);
            return (
              <g key={lane.title} className={`fg-c-${key}`}>
                {lane.nodes.map((n) => {
                  const at = spots[n.id];
                  return at ? (
                    <rect
                      key={n.id}
                      x={at.x}
                      y={at.y}
                      width={W}
                      height={H}
                      rx={10}
                      className={
                        [n.tone === 'muted' ? 'muted' : '', picked === n.id ? 'picked' : '']
                          .join(' ')
                          .trim() || undefined
                      }
                    />
                  ) : null;
                })}
              </g>
            );
          })}
          {view.w ? <rect className="fg-mini-view" x={vx} y={vy} width={vw} height={vh} /> : null}
        </svg>
      )}
    </div>
  );
}

function Inspected({
  node,
  lane,
  near,
  onSelect,
}: {
  node: FlowNode;
  lane: string;
  near: { node: FlowNode; lane: FlowLane }[];
  onSelect: (id: string) => void;
}) {
  const key = laneKey(lane);
  const rows: [string, ReactNode][] = [
    ['What', node.kicker],
    ...(node.stat ? [['Last 24 hours', node.stat] as [string, ReactNode]] : []),
    ...(node.detail ? [['Detail', node.detail] as [string, ReactNode]] : []),
  ];
  return (
    <div className={`fg-inspector-body fg-c-${key}`}>
      <div className="fg-picked">
        <span className="flow-icon">
          <Icon name={nodeIcon(node.id)} />
        </span>
        <div>
          <div className="fg-picked-name">{node.title}</div>
          <div className="hint">
            {node.kicker} · {lane}
          </div>
        </div>
      </div>
      {key === 'applies' ? (
        <div className={'fg-state' + (node.tone === 'muted' ? ' off' : '')}>
          <i aria-hidden="true" />
          {node.tone === 'muted' ? 'Available, currently off' : 'Applied to this API'}
        </div>
      ) : null}
      {node.hint ? <p className="fg-desc">{node.hint}</p> : null}
      <div>
        <h4 className="fg-h">Details</h4>
        <dl className="fg-rows">
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </div>
      {/* the first two open; the rest folded under their titles, a click away */}
      {(node.facts ?? []).map((f, i) => (
        <details key={`${node.id}:${f.title}`} className="fg-facts" open={i < 2}>
          <summary className="fg-h">
            {f.title} <span className="fg-facts-n">{f.rows.length}</span>
          </summary>
          <dl className="fg-rows">
            {f.rows.map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        </details>
      ))}
      {near.length ? (
        <div>
          <h4 className="fg-h">Joined to</h4>
          <div className="fg-near">
            {near.map((x) => (
              <button
                key={x.node.id}
                type="button"
                className={`fg-c-${laneKey(x.lane.title)}`}
                onClick={() => onSelect(x.node.id)}
              >
                <i className="fg-swatch" aria-hidden="true" />
                <span className="fg-near-name">{x.node.title}</span>
                <span className="fg-near-lane">{x.lane.title}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
      {node.to ? (
        <Link className="btn fg-open" to={node.to}>
          Open in {screenOf(node.to)} →
        </Link>
      ) : null}
    </div>
  );
}
