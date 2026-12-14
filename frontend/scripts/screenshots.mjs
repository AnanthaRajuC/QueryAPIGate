// Retakes the documentation screenshots (documentation/screenshots/*.png) of the Console.
//
//   npm run build && QUERYAPIGATE_BIN=../.venv/bin/queryapigate npm run screenshots
//
// Starts a throwaway `queryapigate serve` (fresh home, the example APIs loaded), seeds it through /api/v1 with a
// realistic estate - more connections, keys from roles, traffic, one connection that is down and a key that keeps
// hitting its rate limit, so Alerts has something real to show; an agent over MCP (with `queryapigate mcp` beside it
// for a while), administrators and an export - then photographs each screen at 1400px wide, 2x. The file names are
// the ones README.md, documentation/SCREENSHOTS.md and the how-to guides (guide-NN-*.png) link to; keep them.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { chromium } from '@playwright/test';

const PORT = process.env.PORT ?? '5088';
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'demo-admin';
const OUT = process.env.OUT ?? new URL('../../documentation/screenshots/', import.meta.url).pathname;

const MCP_PORT = String(Number(PORT) + 1);
const MCP = `http://127.0.0.1:${MCP_PORT}/mcp/`;

const home = mkdtempSync(join(tmpdir(), 'queryapigate-shots-'));
const exportsDir = mkdtempSync(join(tmpdir(), 'queryapigate-shots-exports-')); // never inside the home
const dataDir = mkdtempSync(join(tmpdir(), 'queryapigate-shots-data-'));
const env = {
  ...process.env,
  QUERYAPIGATE_HOME: home,
  QUERYAPIGATE_API_KEY: ADMIN,
  QUERYAPIGATE_LOAD_EXAMPLES: '1',
  // For the guides: a write an agent asks for and a person approves (49), an export to a folder (44), and the port
  // of the MCP server the agent calls (47).
  QUERYAPIGATE_ALLOW_WRITES: '1',
  QUERYAPIGATE_CONSOLE_URL: `http://localhost:${PORT}`,
  QUERYAPIGATE_EXPORT_DIRS: exportsDir,
  QUERYAPIGATE_MCP_PORT: MCP_PORT,
};
const bin = process.env.QUERYAPIGATE_BIN ?? 'queryapigate';
const server = spawn(bin, ['serve', '--port', PORT], { stdio: 'ignore', env });
let mcpServer = null;
const stop = () => {
  server.kill('SIGTERM');
  mcpServer?.kill('SIGTERM');
  rmSync(home, { recursive: true, force: true });
  rmSync(exportsDir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
};
process.on('exit', stop);

async function call(method, path, body, key = ADMIN) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

async function waitUp(base = BASE) {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(base + '/health')).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
}

// One MCP tool call, as an agent's client sends it over Streamable HTTP; returns the tool's own JSON result.
async function mcpCall(key, name, args) {
  const res = await fetch(MCP, {
    method: 'POST',
    headers: {
      'X-API-Key': key,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const data = (await res.text()).split('\n').find((line) => line.startsWith('data: '));
  try {
    return JSON.parse(JSON.parse(data.slice(6)).result.content[0].text);
  } catch {
    return null;
  }
}

let approvalId = null;

const keys = {};

// Traffic as it happens, for the screens that show it live (Home, a query's Flow Diagram tab): each key at its own pace, a
// few calls a second in all - the analyst still over its limit, the down connection still failing. Returns a stop.
function liveTraffic() {
  let on = true;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms * (0.6 + Math.random() * 0.8)));
  const pick = (from, to) => from + Math.floor(Math.random() * (to - from + 1));
  const run = (path, k, init = {}) =>
    fetch(BASE + path, { ...init, headers: { 'X-API-Key': k, 'Content-Type': 'application/json' } }).catch(
      () => {},
    );
  const loop = async (every, call) => {
    while (on) {
      await call();
      await pause(every);
    }
  };
  const loops = [
    loop(250, () => run(`/q/example_film_lookup?film_id=${pick(1, 60)}`, keys.acme)),
    loop(400, () => run(`/q/example_top_films?top_n=${pick(3, 10)}`, keys.finance)),
    loop(600, () => run('/q/example_kpi_active_rentals', keys.wall)),
    loop(1500, () => run(`/q/example_monthly_revenue?months=${pick(1, 12)}`, keys.finance)),
    loop(3000, () => run('/q/open_orders', ADMIN)),
    loop(4000, () =>
      run('/execute_sql', keys.analyst, {
        method: 'POST',
        body: JSON.stringify({ sql: 'SELECT COUNT(*) AS films FROM film', connection_name: 'examples' }),
      }),
    ),
  ];
  return async () => {
    on = false;
    await Promise.all(loops);
  };
}

async function seed() {
  // More of an estate around the examples: databases listed but never connected to, and one that is down.
  const connection = (name, details) =>
    call('POST', '/api/v1/connections', { name, active: true, ...details });
  await connection('analytics', {
    db: 'clickhouse',
    host: 'clickhouse.internal',
    port: 8123,
    database: 'events',
    user: 'reporting',
  });
  await connection('warehouse', {
    db: 'postgres',
    host: 'warehouse.internal',
    port: 5432,
    database: 'warehouse',
    user: 'svc_reporting',
  });
  await connection('legacy_orders', {
    db: 'mysql',
    host: '127.0.0.1',
    port: 1,
    database: 'orders',
    user: 'orders_ro',
  });
  await call('POST', '/api/v1/queries', {
    name: 'open_orders',
    description: 'Orders not yet shipped, oldest first',
    sql: "SELECT id, customer_id, placed_at FROM orders WHERE status = 'open' ORDER BY placed_at",
    connection_name: 'legacy_orders',
    collection: 'operations',
    publish: true,
  });
  // Keys from the example roles, one expiring soon, and a scoped analyst key with a tight rate limit.
  const key = async (body) => (await call('POST', '/api/v1/api-keys', body)).body?.secret;
  const acme = await key({ name: 'acme-corp', role: 'example-partner', expires_at: day(3) });
  const finance = await key({ name: 'finance-team', role: 'example-reporting' });
  const wall = await key({ name: 'dashboard-wall', role: 'example-dashboard' });
  await key({ name: 'nightly-export', role: 'example-export', expires_at: day(60) });
  const analyst = await key({ name: 'internal-analyst', connections: ['examples'], rate_limit: '5/minute' });
  await key({ name: 'temp-migration', connections: ['warehouse'] });
  await call('DELETE', '/api/v1/api-keys/temp-migration');
  // Traffic: each key using what it is for, the down connection failing, the analyst over its limit.
  const run = (path, k) => fetch(BASE + path, { headers: { 'X-API-Key': k } });
  for (let id = 1; id <= 8; id++) await run(`/q/example_film_lookup?film_id=${id}`, acme);
  for (const m of [3, 6, 12]) await run(`/q/example_monthly_revenue?months=${m}`, finance);
  for (let i = 0; i < 5; i++) {
    await run('/q/example_kpi_rentals_today', wall);
    await run('/q/example_kpi_active_rentals', wall);
  }
  for (const n of [5, 10, 10, 5, 4]) await run(`/q/example_top_films?top_n=${n}`, finance);
  for (let i = 0; i < 12; i++) await run('/q/open_orders', ADMIN);
  Object.assign(keys, { acme, finance, wall, analyst });
  for (let i = 0; i < 16; i++) {
    await fetch(BASE + '/execute_sql', {
      method: 'POST',
      headers: { 'X-API-Key': analyst, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: 'SELECT COUNT(*) AS films FROM film', connection_name: 'examples' }),
    });
  }
  // AI agents over MCP (guides 47 and 49): one reading - saved queries and ad-hoc SQL - and guide 49's support bot,
  // asking to close a ticket in its helpdesk database, a write that waits for a person.
  const helpdesk = new DatabaseSync(join(dataDir, 'helpdesk.db'));
  helpdesk.exec(
    "CREATE TABLE tickets (id INTEGER PRIMARY KEY, customer TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open');" +
      "INSERT INTO tickets (customer, title) VALUES ('acme', 'Invoice shows the wrong VAT'), " +
      "('globex', 'Export file is empty'), ('acme', 'Cannot reset my password');",
  );
  helpdesk.close();
  await connection('helpdesk', { db: 'sqlite', database: join(dataDir, 'helpdesk.db') });
  await call('POST', '/api/v1/queries', {
    name: 'close_ticket',
    connection_name: 'helpdesk',
    description: 'Close a ticket',
    publish: true,
    sql: "UPDATE tickets SET status = 'closed' WHERE id = :id",
    parameters: { id: { type: 'integer', min: 1 } },
    agent_writes: 'approval',
  });
  const agent = await key({ name: 'rentals-assistant', connections: ['examples'] });
  const supportBot = await key({
    name: 'support-bot',
    connections: [],
    queries: [{ name: 'close_ticket', allow_writes: true }],
  });
  mcpServer = spawn(bin, ['mcp'], { stdio: 'ignore', env });
  await waitUp(`http://127.0.0.1:${MCP_PORT}`);
  for (const n of [5, 10]) await mcpCall(agent, 'example_top_films', { top_n: n });
  for (const id of [3, 7, 12]) await mcpCall(agent, 'example_film_lookup', { film_id: id });
  for (const sql of [
    'SELECT category, COUNT(*) AS films FROM film GROUP BY category ORDER BY films DESC',
    'SELECT title, rental_rate FROM film ORDER BY rental_rate DESC LIMIT 5',
    'SELECT title, rental_rate FROM film ORDER BY rental_rate DESC LIMIT 5',
  ]) {
    await mcpCall(agent, 'execute_sql', { connection_name: 'examples', sql });
  }
  approvalId = (await mcpCall(supportBot, 'close_ticket', { id: 2 }))?.request ?? null;
  // Its part done, the MCP server stops - once its runs are in run history, which it writes in batches - and this
  // one waits until it no longer counts it as running beside it (instances.ALIVE, 90 seconds), or Alerts would warn
  // about two processes sharing a store without Redis.
  for (let i = 0; i < 50; i++) {
    const agents = (await call('GET', '/api/v1/usage/agents')).body?.items ?? [];
    if ((agents.find((a) => a.agent === 'rentals-assistant')?.calls ?? 0) >= 8) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  mcpServer.kill('SIGTERM');
  mcpServer = null;
  for (let i = 0; i < 60; i++) {
    if (!JSON.stringify((await call('GET', '/api/v1/alerts')).body).includes('instances_not_shared')) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  // The team's own administrators (guide 43).
  for (const [name, role] of [
    ['alice', 'owner'],
    ['bob', 'developer'],
    ['carol', 'auditor'],
  ]) {
    await call('POST', '/api/v1/administrators', { name, role, email: `${name}@corp.example` });
    await call('POST', `/api/v1/administrators/${name}/tokens`, { label: 'laptop', expires_at: day(90) });
  }
  // A daily file for a partner (guide 44), to a folder rather than a bucket, run once.
  await call('POST', '/api/v1/destinations', { name: 'acme', url: exportsDir + '/acme/' });
  await call('POST', '/api/v1/exports', {
    name: 'acme-rentals',
    query: 'example_rentals_since',
    destination: 'acme',
    format: 'csv',
    path: 'rentals/{date}/rentals_{run}.csv',
    params: { since: '2026-01-01' },
  });
  await call('POST', '/api/v1/exports/acme-rentals/runs');
  // A heavy query's own limits, for every caller, and its cache: the Limits tab and the head's chips
  await call('PATCH', '/api/v1/queries/example_top_films/versions/1', {
    cache_ttl: 60,
    rate_limit: '600/minute',
    rate_limit_burst: 20,
    max_concurrent: 4,
  });
}

await waitUp();

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
await context.addInitScript((key) => {
  try {
    sessionStorage.setItem('queryapigate-key', key);
    localStorage.setItem('queryapigate-ui-star-cta-dismissed', '1'); // the Star card would cover the sidebar
  } catch {
    // storage unavailable
  }
}, ADMIN);
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const wait = (ms) => page.waitForTimeout(ms);
const go = async (path, ready) => {
  await page.goto(BASE + '/console' + path);
  if (ready) await page.waitForSelector(ready, { timeout: 15_000 });
  await wait(700);
};
const blur = () => page.evaluate(() => document.activeElement?.blur());
// The API Designer's connection: its picker's list, searched by name
const pickConnection = async (name) => {
  await page.click('#run-connection');
  await page.getByLabel('Find a connection').fill(name);
  await page.keyboard.press('Enter');
};
const shot = async (name, height = 900, width = 1400) => {
  await page.setViewportSize({ width, height });
  await wait(400);
  await page.mouse.move(0, 0);
  await page.screenshot({ path: OUT + name + '.png' });
  console.log('wrote', name + '.png');
};

// Guide 01 (how-to/01-turn-your-first-sql-query-into-a-rest-api.md), before the estate below is seeded: the server
// as its reader has it right after `examples load` - one connection, and the guide's own query.
await go('/connections', 'table.grid tbody tr');
await shot('guide-01-connections', 560);
await go('/designer', '.cm-content');
await pickConnection('examples');
await page.locator('.cm-content').first().click();
await page.keyboard.press('Control+a');
await page.keyboard.type(
  'SELECT film_id, title, rating, rental_rate\nFROM film\nWHERE rating = :rating\nORDER BY title',
);
await page.keyboard.press('Escape'); // close the completion popup
await page.fill('#run-param-rating', 'PG');
await page.locator('.runner-side').getByRole('tab', { name: 'Schema' }).click();
await wait(700);
await shot('guide-01-api-designer', 820);
// Save as API: New API, filled in from the Designer - its SQL, connection and :rating typed as run
await page.click('#run-save-as-api-button');
await page.waitForSelector('#q-filename');
await page.fill('#q-filename', 'films_by_rating');
await page.fill('#q-author', 'you');
await page.fill('#q-description', 'Films with a given rating');
await blur();
await wait(500);
await shot('guide-01-save-as-api', 900);

await seed();

// Home live: its charts drawn from what it has seen since it opened, so it watches the traffic for a while first.
let stopTraffic = liveTraffic();
await go('/', '#home-flow .hf-box');
await wait(30_000);
await shot('home', 900);

await go('/alerts', '.alert-row');
await shot('alerts', 1000);

await go('/connections', 'table.grid tbody tr');
await shot('connections', 720, 1820); // wide enough for every column and the row actions

await go('/queries/example_top_films', '.subtabs');
await page.locator('[data-subtab="run"]').click(); // a query opens on Metrics; this one shows Run
await page.waitForSelector('.get-row');
await shot('saved-queries');
await page.locator('[data-subtab="history"]').click();
await wait(700);
await shot('saved-query-history');
await page.locator('[data-subtab="flow"]').click(); // everything the API touches, with its last 24 hours
await page.waitForSelector('section[aria-label="Tables"] .flow-node');
// the cache's hit share and the database's queries a second, live: two reads of /metrics, 5 s apart
await page.waitForSelector('section[aria-label="Cache"] .flow-node:has-text("hits")', { timeout: 20_000 });
// it opens in full view: the sidebar, the list and the query's head out of the way, the board filling the rest - wide
// enough for every lane at 90%, with its rate limits picked so the Inspector shows them
await page.setViewportSize({ width: 2340, height: 1240 });
await wait(900);
await page.locator('.flow-node[data-id="rate"]').click();
await shot('saved-query-flow', 1240, 2340);
await page.keyboard.press('Escape');
await wait(400);
await stopTraffic();

await page.getByRole('button', { name: /^More actions/ }).click();
await page.getByRole('menuitem', { name: 'Move…' }).click();
await page.waitForSelector('#mv-select');
await page.selectOption('#mv-select', 'examples-partner');
await wait(700);
await shot('collections-move');
await page.keyboard.press('Escape');
await wait(400);

await page.locator('[data-subtab="limits"]').click(); // its own limits for every caller
await page.waitForSelector('#limits-save');
await wait(500);
await shot('query-limits', 900);

// Retiring it, filled in but not saved: a sunset and a successor, and the headers every answer would carry
await page.locator('[data-subtab="lifecycle"]').click();
await page.locator('#lifecycle-tab-retire').click();
await page.check('#lifecycle-deprecated');
await page.fill('#lifecycle-sunset', day(90));
await page.fill('#lifecycle-successor', 'example_revenue_by_category');
await blur();
await wait(500);
await shot('query-lifecycle', 1000);

// The endpoint described: method and URL, how to sign in, formats, paging, parameters and the headers worth reading
await page.locator('[data-subtab="connect"]').click();
await page.waitForSelector('#connect-params');
await wait(500);
await shot('query-connect', 1240);

// New collection: a name, its first queries picked from a table, and a key granted it at once - not created
await go('/queries/new/collection', '#nc-name');
await page.fill('#nc-name', 'store-ops');
await page.getByRole('checkbox', { name: 'example_kpi_overdue', exact: true }).check();
await page.getByRole('checkbox', { name: 'example_recent_rentals', exact: true }).check();
await page.getByRole('checkbox', { name: 'Grant key example-dashboard' }).check();
await page.getByRole('checkbox', { name: 'Grant role example-dashboard' }).check();
await page.evaluate(() => {
  document.querySelector('.nc-table')?.scrollTo(0, 0);
  document.querySelector('.page-head')?.scrollIntoView({ block: 'start' });
});
await wait(600);
await shot('new-collection', 1240);

// A query's result columns and their types (ADR 0034), a section down the left of its SQL tab: what
// /openapi.json and MCP tell callers
await go('/queries/example_film_lookup', '.subtabs');
await page.locator('[data-subtab="sql"]').click();
await page.locator('#sql-tab-columns').click();
await page.waitForSelector('#result-columns table');
await wait(500);
await shot('saved-query-columns', 900);

// A query's flow, from its SQL: its tables and the columns read from each, its join and parameters, the query and its
// result columns traced to where they come from - one pointed at, lighting the way it is made
await go('/queries/example_top_films', '.subtabs');
await page.locator('[data-subtab="sql"]').click();
await page.locator('#sql-tab-flow').click();
await page.waitForSelector('[data-qf="o:1"]');
await wait(400);
await page.locator('[data-qf="o:1"]').focus(); // focus lights it as pointing does, and stays while shot() moves the mouse
await wait(400);
await shot('saved-query-flow-sql', 980, 1900);

await go('/catalog', '.cat-table tbody tr'); // API Catalog: every saved query as a row
await shot('api-catalog', 860);
// its Filters: two set (chips under the toolbar, kept in the URL), the panel open with each option's count
await go('/catalog?status=Published&collection=examples-reporting', '.cat-chips');
await page.getByRole('button', { name: 'Filters, 2 set' }).click();
await wait(300);
await shot('api-catalog-filters', 640);

// API templates: the gallery - its Events kind - then one built from a table, its choices beside the SQL and
// parameters they make
await go('/templates', '.tp-card');
await page.getByRole('tab', { name: /Events/ }).click();
await wait(400);
await shot('api-templates', 900);
await go('/templates/search?connection=examples&table=rental', '.tp-sql');
await page
  .getByRole('combobox', { name: 'Add a related table' })
  .selectOption({ label: 'film · by rental.film_id' });
await page.getByRole('tab', { name: /^What a caller may filter on/ }).click(); // its choices are tabs
await page
  .getByRole('group', { name: 'Filters' })
  .getByRole('checkbox', { name: 'rental.customer_id' })
  .uncheck();
await page.getByRole('group', { name: 'Filters' }).getByRole('checkbox', { name: 'film.category' }).check();
await shot('api-template-search', 900);

// API Designer, Build: the same choices as the templates, for any query - here totals per category over a join,
// a filter the caller may give, ordered by a total - and the SQL it writes
await go('/designer', '.cm-content');
await pickConnection('examples');
await page.getByRole('radio', { name: 'Build' }).click();
const build = page.getByRole('group', { name: 'Build the query' });
await build.getByRole('combobox', { name: 'Table', exact: true }).selectOption('rental');
await build
  .getByRole('combobox', { name: 'Add a related table' })
  .selectOption({ label: 'film · by rental.film_id' });
await build.getByRole('radio', { name: 'Totals' }).click();
await build.getByRole('group', { name: 'Group by' }).getByRole('checkbox', { name: 'film.category' }).check();
await build.getByRole('button', { name: '+ Add a total' }).click();
await build.getByRole('combobox', { name: 'Total 2: what' }).selectOption('sum');
await build.getByRole('combobox', { name: 'Add a filter' }).selectOption({ label: 'film.rating' });
await build.getByRole('combobox', { name: 'Filter 1: value' }).selectOption('optional');
await build.getByRole('combobox', { name: 'Add a sort' }).selectOption({ label: 'count' });
await build.getByRole('combobox', { name: 'Sort 1: direction' }).selectOption('desc');
await blur();
await shot('api-designer-build', 1320);

await go('/designer', '.cm-content');
await pickConnection('examples');
await page.locator('.cm-content').first().click();
await page.keyboard.press('Control+a');
await page.keyboard.type(
  '-- Films rented at least :min_rentals times\nSELECT f.title, f.category, COUNT(*) AS rentals\nFROM rental r\n' +
    'JOIN film f ON f.film_id = r.film_id\nGROUP BY f.title, f.category\nHAVING COUNT(*) >= :min_rentals\n' +
    'ORDER BY rentals DESC',
);
await page.keyboard.press('Escape'); // close the completion popup
await page.fill('#run-param-min_rentals', '5');
await page.locator('.runner-side').getByRole('tab', { name: 'Schema' }).click();
await page.click('#run-button');
await page.waitForSelector('table.rs tbody tr', { timeout: 15_000 });
await shot('run-sql', 1180);

await go('/api-keys', 'table.grid tbody tr');
await shot('api-keys', 760);
await go('/roles', 'table.grid tbody tr');
await shot('roles', 620);
await go('/access-map', 'table');
await shot('access-map', 900, 1820); // a column per key
await go('/security-posture', '#posture-score'); // what could be safer, with what to change
await shot('security-posture', 1100);
await go('/caching', 'h1');
await shot('caching', 760);
// MCP server: the Overview - the strip, agents' calls (the MCP process stopped above, so it isn't checked) - then the
// Tools tab with one tool opened to its arguments and result
await go('/mcp', '.mcp-overview .stat-tiles');
await shot('mcp-overview', 1300);
await go('/mcp?tab=tools', '#mcp-tools table tbody tr');
await page.getByRole('button', { name: /example_film_lookup/ }).click();
await shot('mcp', 1000);
// Metrics: every API's runs over the last 24 hours - the APIs tab's table, the seeded traffic spread across them - and
// the Live tab, this process's counters since it started (what /metrics serves to Prometheus)
await go('/metrics?section=apis', '#metrics-apis tbody tr');
await shot('metrics');
await go('/metrics?section=live', '.stat-tiles');
await shot('metrics-live');
// Audit log: the hash chain strip, the tiles, entries by day - one change opened to its fields before and after
await go('/audit-log', 'table.grid tbody tr');
const changed = page
  .locator('tr[data-seq]', { has: page.locator('.tag.act', { hasText: /^(update|set)_/ }) })
  .first()
  .locator('.audit-toggle');
if (await changed.count()) await changed.click();
await wait(400);
await shot('audit-log', 1000);

// The how-to guides' own shots (guide-NN-*.png, in how-to/NN-*.md): the forms, tabs and screens the tour above
// doesn't show, each as the guide's step has it.
const drawer = page.locator('#drawer');
await go('/connections', 'table.grid tbody tr');
await page.getByRole('button', { name: 'New connection' }).click();
await page.waitForSelector('#c-db');
await page.selectOption('#c-db', 'postgres');
await page.locator('#c-name').last().fill('orders');
await page.fill('#c-host', 'orders-db.internal');
await page.fill('#c-port', '5432');
await page.fill('#c-user', 'reporting');
await page.locator('#c-database').last().fill('orders');
await blur();
await page
  .locator('.page-head')
  .first()
  .evaluate((el) => el.scrollIntoView({ block: 'start' }));
await wait(300);
await shot('guide-02-new-connection', 900);

await go('/designer', '.cm-content');
await pickConnection('examples');
await page.locator('.runner-side').getByRole('tab', { name: 'Schema' }).click();
await page.locator('.runner-side').getByText('film', { exact: true }).first().click();
await page.locator('.cm-content').first().click();
await page.keyboard.press('Control+a');
await page.keyboard.type('SELECT title, rating\nFROM film\nWHERE ');
await page.keyboard.press('Escape'); // close the completion popup
await wait(700);
await shot('guide-11-schema-columns', 820);

await go('/roles', 'table.grid tbody tr');
await page.getByRole('button', { name: 'New role' }).first().click();
await page.waitForSelector('#r-name');
await page.fill('#r-name', 'partner');
await page.getByRole('tab', { name: 'Limits' }).click(); // its sections are tabs
await page.fill('#r-rate-limit', '100/minute');
await blur();
await page
  .locator('.page-head')
  .first()
  .evaluate((el) => el.scrollIntoView({ block: 'start' }));
await wait(300);
await shot('guide-15-new-role', 900);

await go('/api-keys', 'table.grid tbody tr');
await page.getByRole('button', { name: 'New API key' }).first().click();
await page.waitForSelector('#k-name');
await page.fill('#k-name', 'acme-reporting');
await page.fill('#k-expires', day(90));
await blur();
await shot('guide-19-new-api-key', 900);
await page.getByRole('tab', { name: 'Limits' }).click();
await page.fill('#k-max-concurrent', '2');
await page.fill('#k-query-timeout', '30');
await page.fill('#k-max-rows', '5000');
await page.fill('#k-quota-calls', '10000');
await page.locator('#k-max-concurrent').evaluate((el) => el.scrollIntoView({ block: 'center' }));
await blur();
await wait(300);
await shot('guide-52-key-limits', 900);
await page.getByRole('tab', { name: 'Masking' }).click();
await page.getByRole('button', { name: 'Add a masking rule' }).click();
await page.getByLabel('Masked column 1').fill('customer.email');
await page.getByLabel('Masking action 1').selectOption('mask');
await page.getByLabel('Masked column 1').evaluate((el) => el.scrollIntoView({ block: 'center' }));
await blur();
await wait(300);
await shot('guide-45-column-masking', 900);

await go('/api-keys', 'table.grid tbody tr');
await page.locator('tr', { hasText: 'finance-team' }).getByRole('button', { name: 'Edit' }).click();
await page.waitForSelector('#k-grace');
await page.locator('#k-grace').evaluate((el) => el.scrollIntoView({ block: 'center' }));
await wait(300);
await shot('guide-50-rotate-key', 900);

await go('/api-keys/acme-corp', 'h2:has-text("acme-corp")');
await shot('guide-21-key-details', 1100);

await go('/queries/example_rentals_since', '.subtabs');
await page.locator('[data-subtab="connect"]').click();
await page.getByRole('tablist', { name: 'Connect with' }).getByRole('tab', { name: 'CLI export' }).click();
await page.locator('.subtabs').evaluate((el) => el.scrollIntoView({ block: 'start' }));
await wait(700);
await shot('guide-31-cli-tab', 900);

await go('/administrators', 'table.grid tbody tr');
await shot('guide-43-administrators', 720);

await go('/exports', 'table.grid tbody tr');
await shot('guide-44-exports', 620);
await page.getByRole('button', { name: 'Runs' }).first().click();
await page.waitForSelector('#export-runs tbody tr');
await shot('guide-44-export-runs', 700);

// Agents: the tiles, each agent with who it signs in as and how its failures split, rentals-assistant opened to its
// Overview - its key, what it read, and its calls across the window
await go('/agents?agent=rentals-assistant', '.agent-activity svg');
await wait(700);
await shot('guide-47-agents', 1000);

if (approvalId) {
  await go(`/approvals/${approvalId}`, '#drawer');
  await shot('guide-49-approval', 900);
} else {
  console.log('no approval request: guide-49-approval not taken');
}

await go('/settings/general', '#settings-tabs');
await wait(400);
await shot('settings', 820);

await go('/integrations/data', '.ig-logo svg');
await shot('integrations', 900);
// how an app calls a saved query: curl, Python, AI clients and Prometheus, filled in from the query's own parameters
await go('/integrations/app?query=example_top_films', '.ca-grid pre');
await shot('integrations-connect-app', 1000);

await go('/help', '#help-docs');
// How-to guides: the docs come from GitHub at the server's release tag, and the guides change least between releases
await page.getByRole('button', { name: 'How-to guides' }).click();
await page.locator('#docs-nav').getByRole('button', { name: 'Your first SQL-to-API' }).click();
await page
  .waitForSelector('#docs-toc a', { timeout: 20_000 })
  .catch(() => console.log('help: docs not reachable'));
await shot('help', 900);

await context.addInitScript(() => {
  try {
    localStorage.setItem('queryapigate-ui-prefs', JSON.stringify({ theme: 'Dark' }));
  } catch {
    // storage unavailable
  }
});
stopTraffic = liveTraffic();
await go('/', '#home-flow .hf-box');
await wait(30_000);
await shot('home-dark', 900);
await stopTraffic();

// Workspaces (ADR 0023) - last, since a second workspace puts the switcher in every screen's sidebar: one for the
// payments team, its lead an owner there and nothing on the server, a developer beside her.
await context.addInitScript(() => {
  try {
    localStorage.setItem('queryapigate-ui-prefs', JSON.stringify({ theme: 'Light' }));
  } catch {
    // storage unavailable
  }
});
await call('POST', '/api/v1/workspaces', { name: 'payments', description: 'The payments team' });
await call('POST', '/api/v1/workspaces', { name: 'catalogue', description: 'Product catalogue and search' });
for (const [name, role] of [
  ['bea', 'owner'],
  ['dmitri', 'developer'],
]) {
  await call('POST', '/api/v1/administrators', { name, role: null, email: `${name}@corp.example` });
  await call('PUT', `/api/v1/workspaces/payments/members/${name}`, { role });
}
await call('POST', '/w/payments/api/v1/connections', {
  name: 'orders-db',
  db: 'postgres',
  host: 'payments-db.internal',
  port: 5432,
  database: 'orders',
  user: 'svc_payments',
  active: true,
});
await go('/workspaces', '#workspaces-table tr[data-name="payments"]');
await page.locator('#workspaces-table tr[data-name="payments"]').click();
await page.waitForSelector('#workspace-members tr[data-name="bea"]');
await shot('workspaces', 820);

// New workspace (guide 60): its members tab, a workspace-only administrator made its owner
await call('POST', '/api/v1/administrators', { name: 'farah', role: null, email: 'farah@corp.example' });
await go('/workspaces/new', '#w-name');
await page.fill('#w-name', 'risk');
await page.fill('#w-description', 'Fraud and risk analytics');
await page.getByRole('tab', { name: /^Members/ }).click();
await page.getByLabel('Role of farah').selectOption('owner');
await page.getByLabel('Role of dmitri').selectOption('developer');
await blur();
await wait(300);
await shot('guide-60-new-workspace', 900);

// New administrator (guide 43): no server-wide role, a role in two workspaces - what that lets them do, area by area
await go('/administrators/new', '#a-name');
await page.fill('#a-name', 'grace');
await page.fill('#a-email', 'grace@corp.example');
await page.getByRole('tab', { name: /^Server-wide role/ }).click();
await page.getByRole('radio', { name: /^None - workspaces only/ }).check();
await page.getByRole('tab', { name: /^Workspaces/ }).click();
await page.getByLabel('Role in payments').selectOption('developer');
await page.getByLabel('Role in catalogue').selectOption('auditor');
await page.getByRole('tab', { name: 'What they can do' }).click();
await blur();
await wait(300);
await shot('guide-43-new-administrator', 1000);
await page.getByRole('tab', { name: /^Data access/ }).click();
await page.waitForSelector('table[aria-label="Databases they can query"] .mono');
await blur();
await wait(300);
await shot('guide-43-new-administrator-data', 900);

// Signed out: the sign-in page, in a tab with no key - the operating system's light and dark.
for (const [name, colorScheme] of [
  ['sign-in', 'light'],
  ['sign-in-dark', 'dark'],
]) {
  const signedOut = await browser.newContext({
    viewport: { width: 1000, height: 640 },
    deviceScaleFactor: 2,
    colorScheme,
  });
  const tab = await signedOut.newPage();
  tab.on('pageerror', (e) => errors.push(e.message));
  await tab.goto(BASE + '/console/');
  await tab.getByRole('heading', { name: 'Sign in to the Console' }).waitFor({ timeout: 15_000 });
  await tab.waitForTimeout(400);
  await tab.screenshot({ path: OUT + name + '.png' });
  console.log('wrote', name + '.png');
  await signedOut.close();
}

await browser.close();
console.log(errors.length ? 'page errors: ' + JSON.stringify(errors) : 'no page errors');
stop();
