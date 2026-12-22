// Run: node --test
// Loads the userscript with a stub page and a fake YouTube, then drives its real code.
const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('node:fs');
const path   = require('node:path');

const SRC = fs.readFileSync(path.join(__dirname, 'yt-history-cleaner.user.js'), 'utf8');

function load(respond) {
  const el = () => ({
    style: {}, dataset: {}, classList: { add() {}, remove() {} }, children: [],
    appendChild() {}, insertBefore() {}, addEventListener() {},
    setAttribute() {}, remove() {}, replaceChildren() {}, scrollIntoView() {},
    querySelectorAll: () => [],
  });
  const els   = {};
  const page  = { height: 0, scrolls: 0 };
  const nav   = [];
  const location = { origin: 'https://www.youtube.com', href: '', pathname: '/feed/history', reloads: 0, reload() { this.reloads++; } };
  const document = {
    cookie: '', addEventListener() {}, createElement: el,
    getElementById: id => (els[id] ??= el()),
    querySelector: () => null, querySelectorAll: () => [],
    documentElement: { get scrollHeight() { return ++page.height; } }, // a feed that never ends
  };
  const window = {
    ytcfg: true, scrollTo() { page.scrolls++; }, removeEventListener() {},
    addEventListener(type, fn) { if (type === 'yt-navigate-finish') nav.push(fn); }, location,
  };
  const ytcfg    = { get: key => (key === 'INNERTUBE_CONTEXT' ? {} : undefined) };
  const requests = [];
  const fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    requests.push(body);
    return respond(body, requests.length);
  };
  const exposed = SRC.replace(/init\(\);\s*\}\)\(\);\s*$/, `init();
    return { handleDateClick, get picked() { return { start: selectedStart, end: selectedEnd }; }, parseSectionDate, isSectionInCustomRange, apiScan, handleScan, handleDelete, initStateIdle, handleRowX,
             stubRemove() { domRemoveItem = async () => ({ ok: true }); },
             get state() { return currentState; }, get cmds() { return _apiCmds; },
             get deleted() { return deletedCount; }, get skipped() { return skippedCount; } };
  })();`).replace('(function () {', 'return (function () {');
  assert.notStrictEqual(exposed, SRC);
  const app = new Function('window', 'document', 'location', 'ytcfg', 'fetch', 'navigator', 'setInterval', 'setTimeout', exposed)(
    window, document, location, ytcfg, fetch, {}, () => 0, fn => setImmediate(fn));
  const go = pathname => { location.pathname = pathname; nav.forEach(fn => fn()); };
  els['ytc-range'] = Object.assign(el(), { value: '7' }); // All time
  return { app, els, go, page, location };
}

const ok   = json => ({ ok: true, status: 200, json: async () => json });
const fail = status => ({ ok: false, status });
const row  = tok => ({ item: { title: { content: 'Remove from watch history' },
                               tap: { clickTrackingParams: 'p', feedbackEndpoint: { feedbackToken: tok } } } });
const day  = (heading, ...toks) => ({ itemSectionRenderer: {
  header: heading && { itemSectionHeaderRenderer: { title: { simpleText: heading } } }, contents: toks.map(row) } });
const more = token => ({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } });
const processed = body => ok({ feedbackResponses: body.feedbackTokens.map(() => ({ isProcessed: true })) });
const toks = cmds => cmds.map(c => c.tok);
const all  = () => true;
const settle = () => new Promise(r => setTimeout(r, 30));
const ymd  = d => d && [d.getFullYear(), d.getMonth() + 1, d.getDate()].join('-');

test('headings parse to dates, month-first and day-first', () => {
  const { app } = load();
  const now = new Date();
  assert.strictEqual(ymd(app.parseSectionDate('Today')), ymd(now));
  assert.strictEqual(ymd(app.parseSectionDate('Yesterday')), ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)));
  for (const h of ['Jun 3, 2024', 'June 3 2024', '3 Jun 2024', '3 June, 2024']) {
    assert.strictEqual(ymd(app.parseSectionDate(h)), '2024-6-3', h);
  }
  assert.strictEqual(ymd(app.parseSectionDate('3 Jun')), ymd(app.parseSectionDate('Jun 3')));
  assert.strictEqual(app.parseSectionDate('Recommended'), null);
});

test('a custom range includes both ends and nothing outside', () => {
  const { app } = load();
  const range = { start: new Date(2024, 5, 3), end: new Date(2024, 5, 5) };
  const hits  = [2, 3, 4, 5, 6].filter(d => app.isSectionInCustomRange(`Jun ${d}, 2024`, range));
  assert.deepStrictEqual(hits, [3, 4, 5]);
});

test('clicking a date twice picks only that day', () => {
  const { app } = load();
  app.handleDateClick(new Date(2024, 5, 3));
  assert.ok(app.isSectionInCustomRange('Jun 2, 2024', app.picked)); // one click: and older
  app.handleDateClick(new Date(2024, 5, 3));
  const hit = h => app.isSectionInCustomRange(h, app.picked);
  assert.deepStrictEqual(['Jun 2, 2024', 'Jun 3, 2024', 'Jun 4, 2024'].map(hit), [false, true, false]);
});

test('"Clear all watch history" is never collected', async () => {
  const clearAll = { button: { text: 'Clear all watch history', feedbackEndpoint: { feedbackToken: 'WIPE' } } };
  const today = day('Today', 'a');
  today.itemSectionRenderer.contents.unshift(clearAll);
  const { app } = load(() => ok({ clearAll, feed: [today] }));
  assert.deepStrictEqual(toks(await app.apiScan(all, null)), ['a']);
});

test('the scan follows every page', async () => {
  const { app } = load(body => ok(body.continuation ? [day('Yesterday', 'b')] : [day('Today', 'a'), more('n')]));
  assert.deepStrictEqual(toks(await app.apiScan(all, null)), ['a', 'b']);
});

test('undated rows: All time takes them, a dated range leaves them out and warns', async () => {
  const t = load(() => ok([day('Yesterday', 'a'), day('???', 'b'), day(null, 'c')]));
  t.app.handleScan();
  await settle();
  assert.deepStrictEqual(toks(t.app.cmds), ['a', 'b', 'c']);

  t.app.initStateIdle();
  t.els['ytc-range'].value = '0';
  const labels = [];
  t.els['ytc-panel'].insertBefore = n => labels.push(n);
  t.app.handleScan();
  await settle();
  assert.deepStrictEqual(toks(t.app.cmds), ['a']);
  assert.ok(labels.some(n => n.className === 'ytc-info ytc-info-red'));
});

async function readyToDelete(count, respond) {
  const names = Array.from({ length: count }, (_, i) => 't' + i);
  let calls = 0;
  const t = load(body => (body.feedbackTokens ? respond(body, ++calls) : ok([day('Today', ...names)])));
  t.app.handleScan();
  await settle();
  assert.strictEqual(t.app.state, 'ready');
  return t;
}

test('nothing is skipped when YouTube only processes the first 30 tokens of a request', async () => {
  const { app } = await readyToDelete(200, body => ok({ feedbackResponses: body.feedbackTokens.map((_, i) => ({ isProcessed: i < 30 })) }));
  app.handleDelete();
  await settle();
  assert.deepStrictEqual([app.state, app.deleted, app.skipped], ['done', 200, 0]);
});

test('the page refreshes itself only after a run that deleted everything', async () => {
  const reloads = async respond => {
    const t = await readyToDelete(60, respond);
    t.app.handleDelete();
    await settle();
    assert.strictEqual(t.app.state, 'done');
    return t.location.reloads;
  };
  assert.strictEqual(await reloads(processed), 1);
  assert.strictEqual(await reloads((body, n) => (n >= 3 ? fail(503) : processed(body))), 0); // stopped early
  assert.strictEqual(await reloads(body => ok({ feedbackResponses: body.feedbackTokens.map((_, i) => ({ isProcessed: i < 5 })) })), 0); // skips
});

test('one 503 during a delete is retried', async () => {
  const { app } = await readyToDelete(200, (body, n) => (n === 3 ? fail(503) : processed(body)));
  app.handleDelete();
  await settle();
  assert.deepStrictEqual([app.state, app.deleted, app.skipped], ['done', 200, 0]);
});

test('a delete that keeps failing stops and shows red, not green', async () => {
  const t = await readyToDelete(200, (body, n) => (n >= 3 ? fail(503) : processed(body)));
  const infos = [];
  t.els['ytc-panel'].insertBefore = n => infos.push(n.className);
  t.app.handleDelete();
  await settle();
  assert.deepStrictEqual([t.app.state, t.app.deleted, t.app.skipped], ['done', 26, 174]);
  assert.ok(!infos.includes('ytc-info ytc-info-green'));
});

test('a refused first delete deletes nothing and is not retried', async () => {
  let calls = 0;
  const { app } = await readyToDelete(10, () => { calls++; return fail(400); });
  app.handleDelete();
  await settle();
  assert.deepStrictEqual([app.state, app.deleted, calls], ['idle', 0, 1]);
});

test('a scan left behind by navigation never reaches the new panel', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const { app, go } = load(async () => { await gate; return ok([day('Today', 'a')]); });
  app.handleScan();
  await settle();
  go('/watch');
  go('/feed/history');
  app.initStateIdle(); // what appendPanel does
  release();
  await settle();
  assert.deepStrictEqual([app.state, app.cmds], ['idle', null]);
});

test('a page-mode scan stops scrolling after leaving', async () => {
  const { app, go, page } = load(() => fail(400));
  app.handleScan();
  await settle();
  assert.ok(page.scrolls > 0);
  go('/watch');
  await settle();
  const before = page.scrolls;
  await settle();
  assert.strictEqual(page.scrolls, before);
});

test('a delete stops when the user leaves and comes straight back', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  let sent = 0;
  const { app, go } = await readyToDelete(500, async (body, n) => { sent = n; if (n === 2) await gate; return processed(body); });
  app.handleDelete();
  await settle();
  go('/watch');
  go('/feed/history');
  app.initStateIdle();
  release();
  await settle();
  assert.deepStrictEqual([sent, app.state, app.deleted], [2, 'idle', 0]);
});

test('removing a row with ✕ after an API scan asks for a new scan', async () => {
  const { app } = await readyToDelete(3, processed);
  app.stubRemove();
  await app.handleRowX({});
  assert.strictEqual(app.state, 'idle');
});
