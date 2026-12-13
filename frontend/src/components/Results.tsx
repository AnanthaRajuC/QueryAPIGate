import { useState, type ReactNode } from 'react';

import { useFeedback, copyText } from '@/app/feedback';
import { usePrefValues } from '@/app/prefs';
import { grouped } from '@/lib/numbers';

import { ChartPanel, numericColumns } from './ChartPanel';
import { SideTabs } from './SideTabs';

// A query response as the classic UI shows it (ui.py execute()/renderResponse()/renderTable()/pager()): the result
// bar (status, rows, range, format, time), the pager, Headers/Copy/Download/Copy as TSV, and the rows table. Laid out
// 'side' (a query's Run tab), the rows, headers and chart are tabs down the left, as the SQL tab's sections are, with
// Copy, Download and Copy as TSV listed under them.

const EXT: Record<string, string> = {
  json: 'json',
  ndjson: 'ndjson',
  csv: 'csv',
  tsv: 'tsv',
  xml: 'xml',
  yaml: 'yaml',
  xlsx: 'xlsx',
  parquet: 'parquet',
};

export interface ResultData {
  ok: boolean;
  status: number;
  statusText: string;
  contentType: string;
  headers: [string, string][];
  page: number;
  size: number;
  hasMore: boolean;
  elapsed: number;
  format: string;
  rows?: Record<string, unknown>[];
  text?: string;
  blob?: Blob;
  error?: string;
}

/** Read a fetch Response into what <Results> shows; a binary format (xlsx, parquet) is downloaded, as in the classic UI. */
export async function readResult(
  response: Response,
  o: { page: number; size: number; format: string; elapsed: number; filename: string },
): Promise<ResultData> {
  const headers: [string, string][] = [];
  response.headers.forEach((v, k) => headers.push([k, v]));
  headers.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const contentType = (response.headers.get('content-type') || '').split(';')[0]!.trim();
  const base: ResultData = {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    contentType,
    headers,
    page: Number(response.headers.get('x-page')) || o.page,
    size: Number(response.headers.get('x-page-size')) || o.size,
    hasMore: response.headers.get('x-has-more') === 'true',
    elapsed: o.elapsed,
    format: o.format,
  };
  if (!response.ok) {
    const text = await response.text();
    let message = text || `HTTP ${response.status}`;
    try {
      const body = JSON.parse(text) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      // not JSON
    }
    return { ...base, error: message };
  }
  if (contentType === 'application/json') {
    const data = (await response.json()) as unknown;
    return Array.isArray(data)
      ? { ...base, rows: data as Record<string, unknown>[] }
      : { ...base, text: JSON.stringify(data, null, 2) };
  }
  if (
    contentType.startsWith('text/') ||
    ['application/xml', 'application/x-yaml', 'application/x-ndjson'].includes(contentType)
  ) {
    return { ...base, text: await response.text() };
  }
  const blob = await response.blob();
  download(blob, `${o.filename}${base.page > 1 ? '-p' + base.page : ''}.${EXT[o.format] || 'bin'}`);
  return { ...base, blob };
}

function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function columnsOf(rows: Record<string, unknown>[]) {
  const cols: string[] = [];
  rows.forEach((r) => Object.keys(r ?? {}).forEach((c) => (cols.includes(c) ? null : cols.push(c))));
  return cols;
}

function toTsv(rows: Record<string, unknown>[]) {
  const cols = columnsOf(rows);
  const cell = (v: unknown) =>
    (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)).replace(
      /[\t\n]/g,
      ' ',
    );
  return [cols.join('\t'), ...rows.map((r) => cols.map((c) => cell(r[c])).join('\t'))].join('\n');
}

export function Results({
  result,
  running,
  filename,
  onPage,
  onPageSize,
  curl,
  panelProps,
  layout = 'panel',
  formats,
}: {
  result: ResultData | null;
  running: boolean;
  filename: string;
  onPage: (page: number) => void;
  onPageSize: (size: number) => void;
  /** 'drawer': a stored response shown as-is (the Caching screen's cache entry) - the status bar above the results
   * panel, with no pager and no timing, as ui.py renderResponse() lays it out when given neither. 'side': the
   * views (rows, headers, chart) as tabs down the left and the actions listed under them (a query's Run tab). */
  layout?: 'panel' | 'drawer' | 'side';
  /** An ad-hoc run's equivalent curl command - adds "Copy as curl" (ui.py asCurl). */
  curl?: string;
  /** id/className for the panel, where a screen's own CSS targets it (the API Designer's #run-results-panel). */
  panelProps?: { id?: string; className?: string };
  /** The format as a choice in the bar, which runs again in the one picked (the API Designer's). */
  formats?: { options: string[]; onChange: (format: string) => void };
}) {
  const { toast } = useFeedback();
  const [showHeaders, setShowHeaders] = useState(false);
  const [showChart, setShowChart] = useState(false);
  const [view, setView] = useState<ResultView>('rows');
  const drawer = layout === 'drawer';
  const frame = (bar: ReactNode, body: ReactNode) =>
    drawer ? (
      <>
        <div className="resbar">{bar}</div>
        <div className="panel results">
          <div className="res-body">{body}</div>
        </div>
      </>
    ) : (
      <div id={panelProps?.id} className={panelProps?.className ?? 'panel'}>
        <div className="resbar">{bar}</div>
        <div className="res-body">{body}</div>
      </div>
    );
  if (drawer && (running || !result)) return frame(null, null);
  if (drawer && result?.error)
    return frame(
      null,
      <div className="res-note err">
        <span className="eb-code">{result.status}</span>
        {result.error}
      </div>,
    );
  if (running) {
    return (
      <div id={panelProps?.id} className={panelProps?.className ?? 'panel'}>
        <div className="resbar" />
        <div className="res-body">
          <div className="res-note">
            <span className="spin" />
            Running…
          </div>
        </div>
      </div>
    );
  }
  if (!result) {
    // A screen with its own results area (the API Designer) shows it empty until the first run, as before.
    return panelProps ? (
      <div id={panelProps.id} className={panelProps.className ?? 'panel'}>
        <div className="resbar" />
        <div className="res-body" />
      </div>
    ) : null;
  }
  if (result.error) {
    return (
      <div id={panelProps?.id} className={panelProps?.className ?? 'panel'}>
        <div className="resbar" />
        <div className="res-body">
          <div className="res-note err">
            <span className="eb-code">{result.status}</span>
            {result.error}
          </div>
        </div>
      </div>
    );
  }
  const rows = result.rows;
  const payload = rows ? JSON.stringify(rows, null, 2) : (result.text ?? null);
  const offset = (result.page - 1) * result.size;
  const base = `${filename}${result.page > 1 ? '-p' + result.page : ''}`;
  const chartable = Boolean(rows && rows.length > 0 && numericColumns(rows, columnsOf(rows)).length > 0);
  const stat = (
    <span className="stat">
      <span>
        <b className="stat-ok">{result.status}</b>
        {result.statusText ? ' ' + result.statusText : ''}
      </span>
      {rows ? (
        <span>
          <b>{rows.length}</b>
          {rows.length === 1 ? ' row' : ' rows'}
        </span>
      ) : null}
      {rows && rows.length ? <span>{`rows ${offset + 1}–${offset + rows.length}`}</span> : null}
      {formats ? null : <span>{result.format}</span>}
      {drawer ? null : <span>{result.elapsed} ms</span>}
    </span>
  );
  const formatChoice = formats && (
    <select
      aria-label="Format"
      className="res-format"
      value={result.format}
      title="Run again in another format"
      onChange={(e) => formats.onChange(e.target.value)}
    >
      {formats.options.map((f) => (
        <option key={f} value={f}>
          {f}
        </option>
      ))}
    </select>
  );
  const pager = drawer ? null : (
    <Pager
      page={result.page}
      size={result.size}
      hasMore={result.hasMore}
      onPage={onPage}
      onPageSize={onPageSize}
    />
  );
  // what can be done with the response, in the bar or (side) listed under the views
  const actions: { id: ActionId; label: string; run: () => void }[] = [
    ...(payload !== null
      ? [
          { id: 'copy' as const, label: 'Copy', run: () => copyText(payload, toast) },
          {
            id: 'download' as const,
            label: 'Download',
            run: () =>
              download(
                new Blob([payload], { type: result.contentType || 'text/plain' }),
                `${base}.${EXT[result.format] || 'txt'}`,
              ),
          },
        ]
      : []),
    ...(rows ? [{ id: 'tsv' as const, label: 'Copy as TSV', run: () => copyText(toTsv(rows), toast) }] : []),
    ...(curl ? [{ id: 'curl' as const, label: 'Copy as curl', run: () => copyText(curl, toast) }] : []),
  ];
  const content = rows ? (
    <RowsTable rows={rows} offset={offset} />
  ) : result.text !== undefined ? (
    <pre className="res-pre">{result.text}</pre>
  ) : result.blob ? (
    <div className="res-note">
      Downloaded <code>{`${base}.${EXT[result.format] || 'bin'}`}</code> (
      {result.blob.size < 1024 ? `${result.blob.size} B` : `${(result.blob.size / 1024).toFixed(1)} KB`})
      <button
        type="button"
        className="btn sm"
        onClick={() => download(result.blob!, `${base}.${EXT[result.format] || 'bin'}`)}
      >
        Download again
      </button>
    </div>
  ) : null;
  const headersTable = (
    <table className="grid">
      <tbody>
        {result.headers.map(([k, v]) => (
          <tr key={k}>
            <td className="mono dim">{k}</td>
            <td className="mono">{v}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  if (layout === 'side') {
    const views: { id: ResultView; label: string; count?: number }[] = [
      { id: 'rows', label: rows ? 'Rows' : result.blob ? 'File' : 'Response', count: rows?.length },
      { id: 'headers', label: 'Headers', count: result.headers.length },
      ...(chartable ? [{ id: 'chart' as const, label: 'Chart' }] : []),
    ];
    const shown = views.some((x) => x.id === view) ? view : 'rows';
    return (
      <div id={panelProps?.id} className={'panel res-side-panel ' + (panelProps?.className ?? '')}>
        <div className="resbar">
          {stat}
          <span className="spacer" />
          {formatChoice}
          {pager}
        </div>
        <div className="vtabbed res-tabbed">
          <div className="res-side">
            <SideTabs
              label="Result"
              prefix="res"
              tabs={views.map((x) => ({ ...x, icon: <ResultIcon id={x.id} /> }))}
              active={shown}
              onSelect={setView}
            />
            {actions.length > 0 && (
              <div className="vtabs res-actions" role="group" aria-label="Result actions">
                {actions.map((a) => (
                  <button key={a.id} type="button" onClick={a.run}>
                    <span className="vtab-icon">
                      <ResultIcon id={a.id} />
                    </span>
                    <span className="vtab-label">{a.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <section
            className="res-view"
            id={`res-${shown}`}
            role="tabpanel"
            aria-labelledby={`res-tab-${shown}`}
          >
            {shown === 'rows' && content}
            {shown === 'headers' && <div className="panel res-headers">{headersTable}</div>}
            {shown === 'chart' && rows && <ChartPanel rows={rows} cols={columnsOf(rows)} />}
          </section>
        </div>
      </div>
    );
  }

  return frame(
    <>
      {stat}
      <span className="spacer" />
      {formatChoice}
      {pager}
      <button type="button" className="btn sm ghost" onClick={() => setShowHeaders((s) => !s)}>
        Headers
      </button>
      {actions.map((a) => (
        <button key={a.id} type="button" className="btn sm ghost" onClick={a.run}>
          {a.label}
        </button>
      ))}
      {chartable && (
        <button type="button" className="btn sm ghost" onClick={() => setShowChart((s) => !s)}>
          Chart
        </button>
      )}
    </>,
    <>
      {content}
      {showChart && rows && rows.length > 0 && <ChartPanel rows={rows} cols={columnsOf(rows)} />}
      <div className="panel headers-panel" hidden={!showHeaders}>
        {headersTable}
      </div>
    </>,
  );
}

type ResultView = 'rows' | 'headers' | 'chart';
type ActionId = 'copy' | 'download' | 'tsv' | 'curl';

/** The side layout's icons: a view's, or an action's. */
function ResultIcon({ id }: { id: ResultView | ActionId }) {
  const d = {
    rows: 'M3 4h18v16H3zM3 9h18M3 14.5h18M9 9v11',
    headers: 'M4 6h16M4 12h10M4 18h13',
    chart: 'M4 20V4M4 20h16M8 16v-4M12 16V8M16 16v-6',
    copy: 'M9 9h11v11H9zM5 15V6a2 2 0 0 1 2-2h9',
    download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
    tsv: 'M3 5h18v14H3zM9 5v14M15 5v14M13 12h-2',
    curl: 'M4 6l5 6-5 6M12 18h8',
  }[id];
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

function Pager({
  page,
  size,
  hasMore,
  onPage,
  onPageSize,
}: {
  page: number;
  size: number;
  hasMore: boolean;
  onPage: (page: number) => void;
  onPageSize: (size: number) => void;
}) {
  const presets = [10, 25, 50, 100, 500];
  if (!presets.includes(size)) presets.push(size);
  presets.sort((a, b) => a - b);
  return (
    <div className="pager">
      <button type="button" className="btn sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        ‹ Prev
      </button>
      <span className="hint">Page</span>
      <input
        type="number"
        min="1"
        defaultValue={page}
        key={page}
        aria-label="Page"
        onChange={(e) => onPage(Math.max(1, Number(e.target.value) || 1))}
      />
      <button
        type="button"
        className="btn sm"
        disabled={!hasMore}
        title={hasMore ? 'X-Has-More: true' : 'No more rows'}
        onClick={() => onPage(page + 1)}
      >
        {hasMore ? 'Next page ›' : 'Next ›'}
      </button>
      <select
        aria-label="Page size"
        value={String(size)}
        onChange={(e) => onPageSize(Number(e.target.value))}
      >
        {presets.map((n) => (
          <option key={n} value={String(n)}>
            {n} / page
          </option>
        ))}
      </select>
    </div>
  );
}

export function RowsTable({ rows, offset = 0 }: { rows: Record<string, unknown>[]; offset?: number }) {
  const { nullDisplay, numberFormat } = usePrefValues();
  if (!rows.length) return <div className="res-note">No rows returned.</div>;
  const cols = columnsOf(rows);
  const numeric = Object.fromEntries(
    cols.map((c) => [
      c,
      rows.every((r) => r[c] === null || r[c] === undefined || typeof r[c] === 'number') &&
        rows.some((r) => typeof r[c] === 'number'),
    ]),
  );
  return (
    <div className="table-wrap">
      <table className="rs">
        <thead>
          <tr>
            <th className="rn">#</th>
            {cols.map((c) => (
              <th key={c} className={numeric[c] ? 'num' : undefined}>
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              <td className="rn">{offset + i + 1}</td>
              {cols.map((c) => {
                const v = row[c];
                if (v === null || v === undefined) {
                  return (
                    <td key={c}>{nullDisplay === 'Blank' ? null : <span className="null">NULL</span>}</td>
                  );
                }
                const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
                return (
                  <td
                    key={c}
                    className={numeric[c] ? 'num' : undefined}
                    title={s.length > 40 ? s : undefined}
                  >
                    {typeof v === 'number' && numberFormat === 'Grouped' ? grouped(v) : s}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
