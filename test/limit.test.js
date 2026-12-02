import { test, before, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeSite } from './fakes/jira-site.js';
import { loadServer, reset, drain, call, stored, ADMIN } from './helpers.js';
import { SHARES, waitStep, nextHour, busyMessage } from '../src/lib/hourly-limit.js';
import { APP_SHARES, notProcessedMessage, groupStoppedMessage, SHORT_BUSY_MESSAGE } from '../src/lib/limit.js';
import { reclaimStep, notReached, withKnownNames, RECLAIM_RESENDS } from '../src/lib/ui.js';
import { isStale } from '../src/lib/scan.js';

/**
 * Jira's hourly limit on a fake site: a scan that waits for it in every phase
 * and carries on without reading anything twice, the site's share running
 * out, the administrator check answered 429, the words on the page, and the
 * reclaim path stopping cleanly with nobody left half way.
 */

let server;
let site;

const HOUR = 3_600_000;
const realNow = Date.now;
const clock = { offset: 0 };

before(async () => {
  server = await loadServer();
  Date.now = () => realNow() + clock.offset;
});
after(() => {
  Date.now = realNow;
});
afterEach(() => {
  clock.offset = 0;
});

const QUOTA = (seconds = 1200) => ({ status: 429, headers: { 'RateLimit-Reason': 'jira-quota-global-based', 'Retry-After': String(seconds) }, body: {} });
const SLOW = (seconds = 7) => ({ status: 429, headers: { 'Retry-After': String(seconds) }, body: {} });
const seedSpent = (fields) =>
  globalThis.__kvs.set('hourly-limit:spent', { hour: Math.floor(Date.now() / HOUR), scan: 0, background: 0, screen: 0, ...fields });

/**
 * Every answer the site gives is logged; `rule(method, url, body)` may answer
 * instead (a refusal), or return undefined for the normal answer.
 */
function intercept(rule = () => undefined) {
  const real = site.handle;
  const log = [];
  site.handle = async (method, rawPath, body, as) => {
    const url = new URL(rawPath, 'https://acme.atlassian.net');
    const res = rule(method, url, body) ?? (await real(method, rawPath, body, as));
    log.push({ method, path: rawPath, url, body, status: res?.status ?? 200 });
    return res;
  };
  return log;
}

/** A rule that answers `answer` the first time `match` matches, and never again. */
const once = (match, answer) => {
  let used = false;
  return (m, u, b) => (!used && match(m, u, b) ? ((used = true), answer) : undefined);
};

/** What the scan read from Jira and got an answer for, as a sorted list (the administrator checks left out). */
const reads = (log) =>
  log
    .filter((c) => c.status < 300 && !c.url.pathname.startsWith('/rest/api/3/mypermissions'))
    .map((c) => `${c.method} ${c.url.pathname} ${[...c.url.searchParams].map(([k, v]) => `${k}=${v}`).join('&')}`)
    .sort();

/**
 * Runs queued scan events as Forge would: an event pushed with a delay runs
 * that much later (the clock moves on), and a retry request runs after its
 * wait. A wake-up that comes before the scan's wait is over must ask Jira
 * nothing. Returns the waits seen.
 */
async function runQueue({ max = 400, onWait = null } = {}) {
  const waits = [];
  for (let ran = 0; globalThis.__queue.length; ran++) {
    assert.ok(ran < max, 'the scan did not finish');
    const event = globalThis.__queue.shift();
    if (event.delayInSeconds) clock.offset += event.delayInSeconds * 1000;
    const st = stored('scan:state');
    const early = Boolean(st?.wait) && Number(st.wait.until) > Date.now();
    const calls = globalThis.__calls.length;
    const res = await server.worker.handler(event);
    if (early) assert.equal(globalThis.__calls.length, calls, 'a wake-up before the time asks Jira nothing');
    const now = stored('scan:state');
    if (now?.wait && !waits.some((w) => w.until === now.wait.until)) {
      waits.push(now.wait);
      if (onWait) await onWait(now);
    }
    if (res?.options?.retryAfter) {
      globalThis.__queue.unshift({ ...event, delayInSeconds: res.options.retryAfter, retryContext: { retryCount: (event.retryContext?.retryCount ?? 0) + 1 } });
    }
  }
  return waits;
}

/** The report as the page and the download use it, without the times. */
function report() {
  const m = stored('report:meta');
  const rows = [];
  for (let i = 0; i < (m?.pages ?? 0); i++) rows.push(...(stored(`report:dormant:${i}`) ?? []));
  const { generatedAt, startedAt, finishedAt, issuesScanned, verified, sweepTruncated, ...rest } = m ?? {};
  return { ...rest, rows };
}

function baseSite() {
  site = makeSite();
  site.addUser(ADMIN, ['g-jsw']);
  site.lastActive[ADMIN] = 1;
  site.addUser('u-idle', ['g-jsw', 'g-team']); // never active
  site.addUser('u-busy', ['g-jsw']);
  site.lastActive['u-busy'] = 3;
  site.addUser('u-two', ['g-jsw', 'g-jsm']); // never active, two products
  // Three sweep pages, all by the admin.
  site.sweep = Array.from({ length: 120 }, (_, i) => ({ id: String(i), fields: { creator: { accountId: ADMIN }, created: new Date(realNow() - 60_000).toISOString() } }));
  site.memberPage = 1;
  reset(site);
}

beforeEach(() => baseSite());

async function scanThrough(rule) {
  const log = intercept(rule);
  const started = await call(server, 'startScan', { days: 90 });
  assert.equal(started.ok, true, started.error);
  const waits = await runQueue();
  assert.equal(stored('scan:state').status, 'complete', stored('scan:state').error);
  return { log, waits, report: report() };
}

// --- the scan waits for the hourly limit, in every phase ----------------------------

const isSweep = (u) => u.pathname === '/rest/api/3/search/jql' && !(u.searchParams.get('jql') ?? '').includes('updatedBy');
const PHASES = [
  ['roles', (m, u) => u.pathname === '/rest/api/3/applicationrole'],
  ['members', (m, u) => u.pathname === '/rest/api/3/group/member' && u.searchParams.get('groupId') === 'g-jsw' && u.searchParams.get('startAt') === '2'],
  ['issues', (m, u) => isSweep(u) && u.searchParams.get('nextPageToken') === '50'],
  // The first probe of one person: the refusal falls between two people.
  ['verify', (m, u) => u.pathname === '/rest/api/3/search/jql' && (u.searchParams.get('jql') ?? '').startsWith('(issue in updatedBy("u-idle", "-90d"))')],
];

for (const [phase, match] of PHASES) {
  test(`a quota 429 in the ${phase} phase: the scan waits, wakes without asking Jira, then carries on from its place and reads nothing twice`, async () => {
    const plain = await scanThrough();
    baseSite();
    const disturbed = await scanThrough(once(match, QUOTA(1200)));
    assert.equal(disturbed.waits.length, 1, 'one wait');
    assert.equal(disturbed.waits[0].why, 'quota');
    assert.deepEqual(disturbed.report, plain.report, 'the same list and totals');
    assert.deepEqual(reads(disturbed.log), reads(plain.log), 'every read made once, none twice');
    assert.equal(disturbed.log.filter((c) => c.status === 429).length, 1);
  });
}

test('a quota 429 in the directory fallback: the same', async () => {
  const fallback = () => {
    baseSite();
    site.sweep = [];
    site.memberPage = 50;
  };
  fallback();
  const forbidRoles = (m, u) => (u.pathname === '/rest/api/3/applicationrole' ? { status: 403, body: {} } : undefined);
  const plain = await scanThrough(forbidRoles);
  assert.equal(plain.report.userSource, 'directory');
  fallback();
  const refuse = once((m, u) => u.pathname === '/rest/api/3/users/search' && u.searchParams.get('startAt') === '4', QUOTA(600));
  const disturbed = await scanThrough((m, u, b) => forbidRoles(m, u) ?? refuse(m, u, b));
  assert.equal(disturbed.waits.length, 1);
  assert.deepEqual(disturbed.report, plain.report);
  assert.deepEqual(reads(disturbed.log), reads(plain.log));
});

test('while it waits the state says so, the page shows when it carries on, it is never stuck, and Cancel still works', async () => {
  intercept(once(PHASES[1][1], QUOTA(1200)));
  await call(server, 'startScan', { days: 90 });
  // Run until the wait is recorded, and look at it before any wake-up.
  while (!stored('scan:state').wait) await server.worker.handler(globalThis.__queue.shift());
  const state = stored('scan:state');
  assert.equal(state.status, 'running');
  assert.equal(state.phase, 'members');
  assert.equal(state.groupQueue[0].startAt, 2, 'the cursor is saved where the refusal came');
  assert.ok(Math.abs(state.wait.until - (Date.now() + 1_200_000)) < 5000);
  const [event] = globalThis.__queue;
  assert.equal(globalThis.__queue.length, 1);
  assert.equal(event.delayInSeconds, 900, 'a wait of 20 minutes is slept in steps of 15 at most');
  assert.ok([...globalThis.__kvs.keys()].some((k) => k.startsWith(`scan:${state.run}:users:`)), 'the users read so far are saved');
  assert.equal(stored('hourly-limit:spent').until, state.wait.until, "the site's count says the limit is used up");

  const status = await call(server, 'getStatus');
  assert.equal(status.stale, false);
  assert.equal(status.waitText, "Jira's hourly limit for this app is used up. The scan carries on by itself in about 20 minutes; nothing is lost and you can leave this page.");
  // Twenty-five minutes without a move would be "stuck" for a scan that is not waiting.
  assert.equal(isStale(state, Date.now() + 25 * 60_000), false, 'waiting is not stuck');
  assert.equal(isStale(state, state.wait.until + 21 * 60_000), true, 'only 20 minutes after the wait ends can it be stuck');
  assert.match((await call(server, 'startScan', { days: 90 })).error, /already running/, 'no restart while it waits');

  // The first wake-up comes 15 minutes on: still waiting, so it asks Jira nothing and sets the next one.
  clock.offset += 900_000;
  const calls = globalThis.__calls.length;
  await server.worker.handler(globalThis.__queue.shift());
  assert.equal(globalThis.__calls.length, calls);
  assert.equal(globalThis.__queue.length, 1);
  assert.ok(globalThis.__queue[0].delayInSeconds >= 30 && globalThis.__queue[0].delayInSeconds <= 310);
  assert.ok(stored('scan:state').wait);

  assert.equal((await call(server, 'cancelScan')).ok, true);
  assert.equal(stored('scan:state').status, 'cancelled');
  await server.worker.handler(globalThis.__queue.shift());
  assert.equal(globalThis.__queue.length, 0, 'a cancelled scan wakes no more');
});

test("the site's share running out: the scan waits for the next hour, then carries on and reads nothing twice", async () => {
  site.sweep = [];
  const plain = await scanThrough();
  baseSite();
  site.sweep = [];
  // This site has 120 points of its scan share left this hour.
  seedSpent({ scan: SHARES.scan - 120 });
  const disturbed = await scanThrough();
  assert.ok(disturbed.waits.length >= 1);
  assert.ok(disturbed.waits.every((w) => w.why === 'share'));
  assert.equal(disturbed.waits[0].until % HOUR, nextHour(0) % HOUR, 'it carries on when the next clock hour starts');
  assert.deepEqual(disturbed.report, plain.report);
  assert.deepEqual(reads(disturbed.log), reads(plain.log), 'a person is never stopped half way by the share, so nothing is read twice');
  assert.equal(disturbed.log.filter((c) => c.status === 429).length, 0, 'the app stopped itself before Jira had to refuse');
});

test("when the site's count already says the hourly limit is used up, the scan waits from its first step and asks Jira nothing", async () => {
  seedSpent({ until: Date.now() + 10 * 60_000 });
  const log = intercept();
  await call(server, 'startScan', { days: 90 });
  await server.worker.handler(globalThis.__queue.shift());
  const state = stored('scan:state');
  assert.equal(state.phase, 'roles');
  assert.equal(state.wait.why, 'quota');
  assert.equal(log.filter((c) => c.url.pathname === '/rest/api/3/applicationrole').length, 0);
  assert.equal((await call(server, 'getStatus')).waitText, "Jira's hourly limit for this app is used up. The scan carries on by itself in about 10 minutes; nothing is lost and you can leave this page.");
});

test("Jira's refusal between the probes of one person makes only that person's check run again", async () => {
  site.sweep = [];
  const plain = await scanThrough();
  baseSite();
  site.sweep = [];
  // u-idle's probes come back inactive; then reading their groups is refused.
  const disturbed = await scanThrough(once((m, u) => u.pathname === '/rest/api/3/user/groups' && u.searchParams.get('accountId') === 'u-idle', QUOTA(300)));
  assert.deepEqual(disturbed.report, plain.report);
  const extra = [...reads(disturbed.log)];
  for (const r of reads(plain.log)) {
    assert.ok(extra.includes(r), `${r} is read after the wait too`);
    extra.splice(extra.indexOf(r), 1);
  }
  assert.equal(extra.length, 3, `u-idle's three probes, once more: ${extra.join(', ')}`);
  assert.ok(extra.every((r) => r.includes('updatedBy("u-idle"')));
});

test('a short "slow down" 429 is still retried after Retry-After, without a wait', async () => {
  const log = intercept(once(PHASES[1][1], SLOW(9)));
  await call(server, 'startScan', { days: 90 });
  const waits = await runQueue();
  assert.deepEqual(waits, []);
  assert.equal(stored('scan:state').status, 'complete');
  assert.equal(log.filter((c) => c.status === 429).length, 1);
});

// --- the administrator check ---------------------------------------------------------

test('the administrator check answered 429 is "busy", not a lock-out', async () => {
  site.once['GET /rest/api/3/mypermissions'] = [QUOTA(540)];
  const quota = await call(server, 'getStatus');
  assert.equal(quota.ok, false);
  assert.equal(quota.forbidden, undefined, 'never "Access denied"');
  assert.equal(quota.busy, true);
  assert.equal(quota.error, "Jira's hourly limit for this app is used up. Try again in about 9 minutes.");
  site.once['GET /rest/api/3/mypermissions'] = [SLOW(3)];
  const slow = await call(server, 'getStatus');
  assert.equal(slow.busy, true);
  assert.equal(slow.forbidden, undefined);
  assert.equal(slow.error, SHORT_BUSY_MESSAGE);
  // A real "no" is still a refusal.
  site.once['GET /rest/api/3/mypermissions'] = [{ status: 403, body: {} }];
  assert.equal((await call(server, 'getStatus')).forbidden, true);
});

test('a passed check is remembered for two minutes for resolvers that only read, never for one that changes anything', async () => {
  let refuseChecks = false;
  const log = intercept((m, u) => (refuseChecks && u.pathname === '/rest/api/3/mypermissions' ? QUOTA(600) : undefined));
  const checks = () => log.filter((c) => c.url.pathname === '/rest/api/3/mypermissions').length;
  assert.equal((await call(server, 'getStatus')).ok, true);
  assert.equal(checks(), 1);
  for (const key of ['getStatus', 'getAllRows', 'getSettings', 'getHistory', 'getSeatCounts', 'getPage']) {
    assert.equal((await call(server, key, {})).ok, true, key);
  }
  assert.equal(checks(), 1, 'the reads used the remembered check');
  // Jira now refuses every check: the changing resolvers ask again, and say "busy".
  refuseChecks = true;
  for (const [key, payload] of [
    ['startScan', { days: 90 }],
    ['cancelScan', {}],
    ['saveSettings', { seatCosts: { 'Jira Software': 10 } }],
    ['hideReviewPrompt', {}],
    ['setProtected', { accountId: 'u-idle', protected: true }],
    ['reclaim', { accountIds: ['u-idle'] }],
    ['undo', { entryId: 'x' }],
  ]) {
    const res = await call(server, key, payload);
    assert.equal(res.busy, true, `${key} asks Jira again`);
    assert.equal(res.forbidden, undefined, key);
  }
  assert.equal(checks(), 8);
  assert.equal(stored('scan:state'), undefined, 'nothing was started');
  assert.equal(stored('protected'), undefined, 'nothing was changed');
  assert.equal((await call(server, 'getStatus')).ok, true, 'a read still works for the two minutes');
  clock.offset += 121_000;
  assert.equal((await call(server, 'getStatus')).busy, true, 'after two minutes Jira is asked again');
  // The account ID is not in the key.
  assert.ok([...globalThis.__kvs.keys()].some((k) => k.startsWith('hourly-limit:admin:')));
  assert.ok(![...globalThis.__kvs.keys()].some((k) => k.includes(ADMIN)));
});

test('only resolvers that read are marked to use the remembered check', () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const marked = [...src.matchAll(/define\('(\w+)', readOnly\(/g)].map((m) => m[1]).sort();
  assert.deepEqual(marked, ['getAllRows', 'getHistory', 'getPage', 'getSeatCounts', 'getSettings', 'getStatus']);
  for (const key of ['startScan', 'cancelScan', 'saveSettings', 'hideReviewPrompt', 'setProtected', 'reclaim', 'undo']) {
    assert.match(src, new RegExp(`define\\('${key}', async`), `${key} asks Jira every time`);
  }
});

test('the status poll reads storage only, every 15 seconds', async () => {
  await call(server, 'getStatus');
  const before = globalThis.__calls.length;
  for (let i = 0; i < 5; i++) assert.equal((await call(server, 'getStatus')).ok, true);
  assert.equal(globalThis.__calls.length, before, 'no call to Jira');
  const page = readFileSync(new URL('../src/frontend/index.jsx', import.meta.url), 'utf8');
  assert.match(page, /setInterval\(refresh, 15000\)/);
  assert.ok(!/setInterval\(refresh, [1-9]\d{0,3}\)/.test(page), 'no poll faster than 15 seconds');
});

// --- the reclaim path ---------------------------------------------------------------

async function scanFirst() {
  site.memberPage = 50;
  site.sweep = [];
  await call(server, 'startScan', { days: 90 });
  await drain(server);
  assert.equal(stored('scan:state').status, 'complete');
  globalThis.__calls = [];
}

const entries = async () => (await call(server, 'getHistory', { page: 0 })).entries;
const QUOTA_LINE = /^Not processed: Jira's hourly limit for this app is used up\. Nothing was changed for this person\. Try again in about (\d+ minutes|a minute|an hour)\.$/;

test("when the site's count says the hourly limit is used up, a batch reads nothing and every person gets a line", async () => {
  await scanFirst();
  seedSpent({ until: Date.now() + 15 * 60_000 });
  const log = intercept();
  const res = await call(server, 'reclaim', { accountIds: ['u-idle', 'u-two'] });
  assert.equal(res.ok, true);
  assert.equal(res.stop.why, 'quota');
  assert.deepEqual(res.results.map((r) => r.accountId), ['u-idle', 'u-two']);
  for (const r of res.results) {
    assert.equal(r.notProcessed, true);
    assert.equal(r.error, "Not processed: Jira's hourly limit for this app is used up. Nothing was changed for this person. Try again in about 15 minutes.");
  }
  assert.deepEqual(log.filter((c) => !c.url.pathname.startsWith('/rest/api/3/mypermissions')), [], 'nothing read for the batch');
  assert.equal(site.removed.length, 0);
  assert.deepEqual(await entries(), []);
});

test("when this site's share is used up, the batch stops the same way, with the share's words", async () => {
  await scanFirst();
  seedSpent({ scan: SHARES.scan - 50 });
  const res = await call(server, 'reclaim', { accountIds: ['u-idle'] });
  assert.equal(res.stop.why, 'share');
  assert.match(res.results[0].error, /^Not processed: this site has used its share of Jira's hourly limit for this app\. Nothing was changed for this person\. Try again in about (\d+ minutes|a minute|an hour)\.$/);
  assert.equal(site.removed.length, 0);
});

const READS = [
  ['the live product groups', (m, u) => u.pathname === '/rest/api/3/applicationrole', 0],
  ['the activity check', (m, u) => u.pathname === '/rest/api/3/search/jql' && (u.searchParams.get('jql') ?? '').includes('"u-two"'), 1],
  ["the person's groups", (m, u) => u.pathname === '/rest/api/3/user/groups' && u.searchParams.get('accountId') === 'u-two', 1],
  ['the administrator question', (m, u, b) => u.pathname === '/rest/api/3/permissions/check' && b?.accountId === 'u-two', 1],
];

for (const [what, match, from] of READS) {
  test(`a quota 429 on ${what}: nothing changes for that person or anyone after, each gets a line, and the run is told to stop`, async () => {
    await scanFirst();
    intercept((m, u, b) => (match(m, u, b) ? QUOTA(900) : undefined));
    const res = await call(server, 'reclaim', { accountIds: ['u-idle', 'u-two'] });
    assert.equal(res.ok, true);
    assert.equal(res.stop.why, 'quota');
    const done = res.results.slice(0, from);
    const left = res.results.slice(from);
    for (const r of done) assert.equal(r.ok, true, 'the people before it are reclaimed in full');
    assert.deepEqual(left.map((r) => r.accountId), ['u-idle', 'u-two'].slice(from));
    for (const r of left) {
      assert.equal(r.notProcessed, true);
      assert.match(r.error, QUOTA_LINE);
    }
    assert.ok(!site.removed.some((c) => c.accountId === 'u-two'), 'no group change for u-two');
    assert.deepEqual((await entries()).map((e) => e.accountId), done.map((r) => r.accountId), 'History holds only real changes');
    // A failed read never counts as inactive and never removes anyone.
    assert.ok(site.groups['g-jsw'].members.includes('u-two') && site.groups['g-jsm'].members.includes('u-two'));
  });
}

test('a quota 429 on the live product groups never falls back to the scan\'s map; a short 429 or another failure neither', async () => {
  await scanFirst();
  intercept(once((m, u) => u.pathname === '/rest/api/3/applicationrole', SLOW(7)));
  const slow = await call(server, 'reclaim', { accountIds: ['u-idle', 'u-two'] });
  assert.equal(slow.retryAfter, 7);
  assert.deepEqual(slow.results.map((r) => r.retry), [true, true]);
  assert.equal(slow.stop, undefined);
  intercept(once((m, u) => u.pathname === '/rest/api/3/applicationrole', { status: 500, body: {} }));
  const failed = await call(server, 'reclaim', { accountIds: ['u-idle'] });
  assert.match(failed.results[0].error, /^Nothing was changed for this person: the app could not read which groups give each Jira product just now\. Jira returned 500\./);
  assert.equal(site.removed.length, 0);
  assert.deepEqual(await entries(), []);
});

test('a quota 429 on the first group change: nothing changed, no History entry, and the next person is not processed', async () => {
  await scanFirst();
  const log = intercept(once((m, u) => m === 'DELETE' && u.searchParams.get('accountId') === 'u-two', QUOTA(900)));
  const res = await call(server, 'reclaim', { accountIds: ['u-two', 'u-idle'] });
  assert.equal(res.stop.why, 'quota');
  assert.equal(res.results[0].notProcessed, true);
  assert.equal(res.results[0].partial, false);
  assert.match(res.results[0].error, QUOTA_LINE);
  assert.equal(res.results[0].retry, false, 'not sent again in place');
  assert.equal(res.results[1].notProcessed, true);
  assert.equal(log.filter((c) => c.method === 'DELETE').length, 1, 'the refused change only; the next group was not tried');
  assert.deepEqual(site.removed, [], 'nothing was left');
  assert.ok(site.groups['g-jsw'].members.includes('u-two'));
  assert.deepEqual(await entries(), []);
});

test('a quota 429 between two group changes of one person is recorded as partly reclaimed, group by group, with clear words', async () => {
  await scanFirst();
  intercept(once((m, u) => m === 'DELETE' && u.searchParams.get('groupId') === 'g-jsm', QUOTA(900)));
  const res = await call(server, 'reclaim', { accountIds: ['u-two', 'u-idle'] });
  assert.equal(res.stop.why, 'quota');
  const [two, idle] = res.results;
  assert.equal(two.partial, true);
  assert.deepEqual(two.groupsLeft, ['jira-software-users-acme']);
  assert.deepEqual(two.freedProducts, ['Jira Software'], 'Service Management is still held through the group not left');
  assert.equal(two.error, groupStoppedMessage(900_000));
  assert.match(two.error, /^Jira's hourly limit for this app is used up, so the app stopped before this group\. Nothing was changed for this group; try again in about 15 minutes\.$/);
  assert.equal(idle.notProcessed, true);
  const [entry] = await entries();
  assert.equal(entry.status, 'partial');
  assert.deepEqual(entry.groups.map((g) => [g.groupId, g.ok, Boolean(g.quota)]), [['g-jsw', true, false], ['g-jsm', false, true]]);
  assert.ok(site.groups['g-jsm'].members.includes('u-two'));
  assert.ok(!site.groups['g-jsw'].members.includes('u-two'));
  assert.ok(site.groups['g-jsw'].members.includes('u-idle'), 'the next person is untouched');
});

test('there must be room for the whole person before the first group change: reads that used it up change nothing', async () => {
  await scanFirst();
  // u-idle turns out to be in 60 more groups: reading them costs more than was allowed for.
  for (let n = 0; n < 60; n++) site.groups[`g-x${n}`] = { name: `team-${n}`, members: ['u-idle'] };
  seedSpent({ scan: SHARES.scan - 118 });
  const log = intercept();
  const res = await call(server, 'reclaim', { accountIds: ['u-idle'] });
  assert.ok(log.some((c) => c.url.pathname === '/rest/api/3/user/groups'), 'the reads were made');
  assert.equal(res.stop.why, 'share');
  assert.equal(res.results[0].notProcessed, true);
  assert.ok(!log.some((c) => c.method === 'DELETE'), 'no group change');
  assert.ok(!log.some((c) => c.url.pathname === '/rest/api/3/permissions/check'));
  assert.deepEqual(await entries(), []);
});

test('the administrator check of a batch answered 429 stops the run with a line for each person, never "Access denied"', async () => {
  await scanFirst();
  site.once['GET /rest/api/3/mypermissions'] = [QUOTA(1800)];
  const res = await call(server, 'reclaim', { accountIds: ['u-idle'] });
  assert.equal(res.ok, false);
  assert.equal(res.busy, true);
  assert.equal(res.forbidden, undefined);
  assert.equal(res.stop.message, notProcessedMessage('quota', 1_800_000));
  assert.equal(site.removed.length, 0);
});

test('which group grants which product is read about once a minute in a run, not once a batch, and reclaim looks up no names', async () => {
  site.addUser('u-3', ['g-jsw']);
  await scanFirst();
  const log = intercept();
  const roleReads = () => log.filter((c) => c.url.pathname === '/rest/api/3/applicationrole').length;
  assert.equal((await call(server, 'reclaim', { accountIds: ['u-idle'] })).results[0].ok, true);
  assert.equal((await call(server, 'reclaim', { accountIds: ['u-two'] })).results[0].ok, true);
  assert.equal(roleReads(), 1);
  clock.offset += 61_000;
  const third = await call(server, 'reclaim', { accountIds: ['u-3'] });
  assert.equal(third.results[0].ok, true);
  assert.equal(roleReads(), 2, 'read again once the minute is over');
  assert.equal(third.results[0].displayName, null);
  assert.equal(log.filter((c) => c.url.pathname === '/rest/api/3/user/bulk').length, 0, 'no name look-ups in a reclaim');
});

test('an undo Jira refuses for its hourly limit says so per group, keeps the entry, and works once the hour turns', async () => {
  await scanFirst();
  await call(server, 'reclaim', { accountIds: ['u-two'] });
  const [entry] = await entries();
  intercept(once((m, u) => m === 'POST' && u.pathname === '/rest/api/3/group/user', QUOTA(600)));
  const res = await call(server, 'undo', { entryId: entry.id });
  assert.equal(res.ok, false);
  assert.match(res.error, /Jira's hourly limit for this app is used up, so this group was not put back yet\. Try again in about 10 minutes\./);
  assert.equal(site.added.length, 0, 'the rest were not tried');
  assert.equal((await entries())[0].status, 'reclaimed');
  assert.equal((await call(server, 'undo', { entryId: entry.id })).ok, true);
  assert.equal((await entries())[0].status, 'restored');
});

test('after a reclaim the list can be read again without names, and the page keeps the names it has', async () => {
  await scanFirst();
  const log = intercept();
  const res = await call(server, 'getAllRows', { names: false });
  assert.equal(res.ok, true);
  assert.ok(res.rows.length > 0 && res.rows.every((r) => r.displayName === undefined));
  assert.equal(log.filter((c) => c.url.pathname === '/rest/api/3/user/bulk').length, 0);
  const named = (await call(server, 'getAllRows')).rows;
  assert.deepEqual(withKnownNames(res.rows, named), named);
  assert.equal(withKnownNames(res.rows, named.slice(1)), null, 'a row with no known name: read again with names');
});

test('the Rovo summary looks up no names; a busy administrator check gives the busy words', async () => {
  await scanFirst();
  const log = intercept();
  const me = { principal: { accountId: ADMIN } };
  const summary = await server.agent.getReclaimSummary({}, me);
  assert.equal(summary.inactiveUsers, 2);
  assert.equal(log.filter((c) => c.url.pathname === '/rest/api/3/user/bulk').length, 0);
  const list = await server.agent.listReclaimCandidates({ limit: 1 }, me);
  assert.equal(list.shown, 1);
  assert.match(list.users[0].name, /^Name /);
  clock.offset += 121_000;
  site.once['GET /rest/api/3/mypermissions'] = [QUOTA(300)];
  assert.equal(await server.agent.getReclaimHistory({}, me), busyMessage('Jira', 300_000));
});

// --- the page's reclaim loop ----------------------------------------------------------

test('the page ends a run at the hourly limit: no sleep, nobody sent again, a line for everyone', () => {
  const stop = { why: 'quota', waitMs: 12 * 60_000, message: notProcessedMessage('quota', 12 * 60_000) };
  assert.equal(stop.message, "Not processed: Jira's hourly limit for this app is used up. Nothing was changed for this person. Try again in about 12 minutes.");
  const fromServer = reclaimStep({ ok: true, stop, retryAfter: 30, results: [{ accountId: 'a', ok: true }, { accountId: 'b', ok: false, notProcessed: true, error: stop.message }] }, ['a', 'b']);
  assert.equal(fromServer.stop, stop);
  assert.equal(fromServer.waitMs, 0, 'a quota wait is not slept on');
  assert.deepEqual(fromServer.again, []);
  assert.deepEqual(fromServer.results.map((r) => r.accountId), ['a', 'b']);
  const fromCheck = reclaimStep({ ok: false, busy: true, quota: true, stop, error: 'x' }, ['c', 'd']);
  assert.equal(fromCheck.stop, stop);
  assert.deepEqual(fromCheck.results, [notReached('c', stop), notReached('d', stop)]);
  assert.deepEqual(notReached('e', stop), { accountId: 'e', ok: false, notProcessed: true, error: stop.message });
});

test('the page still waits a little and sends again on a short "slow down", at most twice a person', () => {
  const tries = {};
  const slow = { ok: true, retryAfter: 90, results: [{ accountId: 'a', ok: false, retry: true, error: 'slow' }] };
  for (let n = 0; n < RECLAIM_RESENDS; n++) {
    const step = reclaimStep(slow, ['a'], tries);
    assert.deepEqual(step.again, ['a']);
    assert.equal(step.waitMs, 60_000, 'a minute at most');
  }
  assert.deepEqual(reclaimStep(slow, ['a'], tries).results.map((r) => r.accountId), ['a'], 'then it gets its line');
  const busy = reclaimStep({ ok: false, busy: true, waitMs: 3000, error: SHORT_BUSY_MESSAGE }, ['b'], {});
  assert.deepEqual(busy.again, ['b']);
  assert.equal(busy.waitMs, 3000);
  const denied = reclaimStep({ ok: false, forbidden: true, error: 'no' }, ['c'], {});
  assert.equal(denied.end, true);
});

// --- the sweep by points ------------------------------------------------------------

test('the sweep stops once recent pages prove fewer new people than a page is worth', () => {
  const { sweepNoLongerPays, SWEEP_RECENT_PAGES, SWEEP_MIN_NEW_PER_PAGE, SWEEP_PAGE_POINTS, CHECK_POINTS } = server.worker;
  assert.equal(SWEEP_PAGE_POINTS, 51);
  assert.ok(SWEEP_MIN_NEW_PER_PAGE <= SWEEP_PAGE_POINTS / CHECK_POINTS, 'it never keeps a page that costs more than the checks it saves');
  assert.equal(SWEEP_RECENT_PAGES * SWEEP_MIN_NEW_PER_PAGE, 60);
  assert.equal(sweepNoLongerPays([50, 40], 100), false, 'too few pages to tell');
  assert.equal(sweepNoLongerPays([30, 20, 9], 100), true, '59 in three pages');
  assert.equal(sweepNoLongerPays([30, 20, 10], 100), false, '60 in three pages');
  assert.equal(sweepNoLongerPays([5], 0), true, 'everyone is proven active');
});

function sweepSite(users, sweepBy) {
  site = makeSite();
  site.addUser(ADMIN, ['g-jsw']);
  site.lastActive[ADMIN] = 1;
  for (const [id, active] of users) {
    site.addUser(id, ['g-jsw']);
    if (active) site.lastActive[id] = 1;
  }
  site.sweep = sweepBy.map((id, i) => ({ id: String(i), fields: { creator: { accountId: id }, created: new Date(realNow() - 60_000).toISOString() } }));
  reset(site);
}

test('a sweep that stops paying ends early, and the list is the same as with no sweep at all', async () => {
  const users = Array.from({ length: 30 }, (_, n) => [`u-${n}`, n < 20]);
  const active = users.filter(([, a]) => a).map(([id]) => id);
  // 10 pages of 50: every active person on the first page, the same people after.
  const by = Array.from({ length: 500 }, (_, i) => (i < 50 ? [ADMIN, ...active][i % 21] : active[i % 20]));
  sweepSite(users, []);
  const none = await scanThrough();
  sweepSite(users, by);
  const swept = await scanThrough();
  const pages = swept.log.filter((c) => isSweep(c.url)).length;
  assert.equal(pages, 3, 'the sweep stopped after three pages of ten');
  assert.deepEqual(swept.report, none.report, 'the same list and totals');
  assert.equal(swept.report.rows.length, 10);
});

test('a sweep that keeps paying is read on, until everyone is proven active; the list is the same', async () => {
  const users = Array.from({ length: 200 }, (_, n) => [`u-${n}`, true]);
  const by = [ADMIN, ...users.map(([id]) => id), ...users.map(([id]) => id)];
  sweepSite(users, []);
  const none = await scanThrough();
  sweepSite(users, by);
  const swept = await scanThrough();
  assert.equal(swept.log.filter((c) => isSweep(c.url)).length, 5, 'five pages prove all 201, the rest is not read');
  assert.equal(swept.log.filter((c) => (c.url.searchParams.get('jql') ?? '').includes('updatedBy(')).length, 1, 'only the first check for the person who started the scan');
  assert.deepEqual(swept.report, none.report);
});

// --- each access group read once ------------------------------------------------------

test('a group that grants two products is read once, and every member gets both', async () => {
  site = makeSite();
  site.groups['g-both'] = { name: 'jira-all-products', members: [] };
  site.roles[0].groups.push('g-both');
  site.roles[1].groups.push('g-both');
  site.addUser(ADMIN, ['g-jsw']);
  site.lastActive[ADMIN] = 1;
  site.addUser('u-b1', ['g-both']);
  site.addUser('u-b2', ['g-both', 'g-jsw']);
  site.addUser('u-s', ['g-jsm']);
  site.sweep = [];
  reset(site);
  const { log, report: r } = await scanThrough();
  assert.equal(log.filter((c) => c.url.pathname === '/rest/api/3/group/member' && c.url.searchParams.get('groupId') === 'g-both').length, 1);
  const rows = Object.fromEntries(r.rows.map((x) => [x.accountId, x]));
  assert.deepEqual(rows['u-b1'].products, ['Jira Software', 'Jira Service Management']);
  assert.deepEqual(rows['u-b2'].products, ['Jira Software', 'Jira Service Management']);
  assert.deepEqual(rows['u-s'].products, ['Jira Service Management']);
  assert.deepEqual(r.licensedByProduct, { 'Jira Software': 3, 'Jira Service Management': 3 });
  assert.deepEqual(r.dormantByProduct, { 'Jira Software': 2, 'Jira Service Management': 3 });
  const { memberQueue, inRoleOrder } = server.worker;
  assert.deepEqual(
    memberQueue([{ name: 'A', groups: [{ groupId: 'g12', name: 'x' }] }, { name: 'B', groups: [{ groupId: 'g2', name: 'y' }] }, { name: 'C', groups: [{ groupId: 'g12', name: 'x' }] }]),
    [{ groupId: 'g12', groupName: 'x', products: ['A', 'C'], startAt: 0 }, { groupId: 'g2', groupName: 'y', products: ['B'], startAt: 0 }]
  );
  assert.deepEqual(inRoleOrder(['A', 'C', 'B'], [{ name: 'A' }, { name: 'B' }, { name: 'C' }]), ['A', 'B', 'C'], 'the order the report always used');
});

// --- shares and words -----------------------------------------------------------------

test("the app keeps the kit's shares: three sites can scan or reclaim in one hour", () => {
  assert.deepEqual(APP_SHARES, SHARES);
  assert.ok(3 * APP_SHARES.scan <= 65_000);
  assert.equal(waitStep(Date.now() + 40 * 60_000, Date.now()), 900);
  assert.equal(server.index.PERSON_MOST, 4 + 101 + 3 + 5);
  assert.equal(server.index.ROLES_FRESH_MS, 60_000);
});
