import api, { route } from '@forge/api';
// Every retry request (InvocationError) carries retryData: Forge's runtime fails one without it (seen November 2026).
import { Queue, InvocationError, InvocationErrorCode } from '@forge/events';
import {
  fetchApplicationRoles,
  fetchGroupMemberPage,
  fetchDirectoryPage,
  fetchActivityPage,
  verifyCandidate,
  wasActiveWithin,
  VERIFY_MOST,
} from './lib/jira.js';
import { mustWait, waitStep, isWaiting, spend } from './lib/hourly-limit.js';
import { openLimit, room, answer } from './lib/limit.js';
import { USER_GROUPS_MOST } from './lib/reclaim.js';
import {
  SHARDS,
  getScanState,
  setScanState,
  upsertUsers,
  markActive,
  getShardUsers,
  getShardActive,
  appendDormant,
  buildReport,
  clearRun,
} from './lib/store.js';
import { buildGroupsMeta, adminGroupNames } from './lib/reclaim.js';

const queue = new Queue({ key: 'scan-queue' });

/**
 * The scan is a state machine driven by the async event queue:
 *
 *   roles -> members -> issues -> verify -> finalize
 *
 * Each invocation does a bounded slice, commits its cursor, and re-queues
 * itself. Work inside a slice is accumulated in memory and written to storage
 * ONCE at the end, so a slice costs a handful of storage operations, not
 * hundreds. If a slice dies mid-way, the next event resumes from the last
 * committed cursor; every write is idempotent, so replaying is safe.
 */
// Forge stops a chain of queue events after 1,000 pushes, so a slice does as
// much as its time allows: the manifest gives the function 300 seconds and a
// slice stops itself at 240. The counts below only bound what one slice holds
// in memory before it writes.
const SLICE = {
  memberPages: 200,
  directoryPages: 120,
  issuePages: 75,
  verifyUsers: 250,
  softBudgetMs: 240_000, // stop early; the manifest gives the function 300s
};
const DIRECTORY_PAGE = 200;
const ISSUE_PAGE = 50;
const MAX_ISSUE_PAGES = 400; // sweep ceiling; verify makes a partial sweep harmless
const MAX_TRANSIENT_RETRIES = 6;

/**
 * The sweep is kept only while it pays, counted in Atlassian's points. A
 * sweep page costs 1 + 50 = 51 points. Each person it proves active is
 * spared the one-by-one check, which costs 2 points (a JQL probe that finds
 * one work item), so a page pays for itself while it proves about 51 / 2 = 25
 * people the scan had not seen act yet. The check also takes one request per
 * person, so the sweep is kept a little longer than that: it stops once the
 * last SWEEP_RECENT_PAGES pages proved fewer than SWEEP_MIN_NEW_PER_PAGE new
 * people a page on average (fewer than 3 x 20 = 60 together), or once every
 * listed user is proven active. Everyone it did not prove active is checked
 * one by one, so where the sweep stops never changes the list.
 */
export const SWEEP_PAGE_POINTS = 1 + ISSUE_PAGE;
export const CHECK_POINTS = 2;
export const SWEEP_RECENT_PAGES = 3;
export const SWEEP_MIN_NEW_PER_PAGE = 20;

export const SWEEP_TRUNCATED_WARNING =
  `This site had more than ${MAX_ISSUE_PAGES * ISSUE_PAGE} issues updated in the window, so the activity sweep stopped at the most recent ${MAX_ISSUE_PAGES * ISSUE_PAGE}. Every remaining user was still checked individually against all issues the app can see, comments included, so the list is not affected. The scan just took longer.`;

export const uncheckedWarning = (n) =>
  `${n} ${n === 1 ? 'user' : 'users'} could not be checked: Jira rejected the activity query for ${n === 1 ? 'that account' : 'those accounts'}. ${n === 1 ? 'That user is' : 'They are'} not on the list and cannot be reclaimed.`;

const now = () => Date.now();
const overBudget = (t0) => now() - t0 > SLICE.softBudgetMs;

// @forge/events v2+ invokes a consumer function directly with an AsyncEvent;
// the pushed payload is on `event.body`. Resolvers are not used here.
export async function handler(event) {
  const body = event?.body ?? {};
  const state = await getScanState();
  if (!state || state.status !== 'running' || state.run !== body.run) {
    return; // superseded or cancelled: drop the event, do not re-queue
  }
  // Events are delivered at least once. Every commit bumps `seq` and sends it
  // with the next event, so a duplicate or late copy is dropped instead of
  // running the slice twice and forking the scan.
  if ((body.seq ?? 0) !== (state.seq ?? 0)) return;

  // Waiting for Jira's hourly limit (or this site's share of it). A wake-up
  // before the time asks Jira nothing: it only sets the next wake-up, at most
  // 15 minutes on, which also keeps the scan from looking stuck.
  if (isWaiting(state.wait, now())) {
    const live = await commit(state, { wait: state.wait }, { delay: waitStep(state.wait.until, now()) });
    if (live === false) await clearRun(state.run);
    return undefined;
  }

  // What this slice reads from Jira is counted against the site's share for a
  // scan, and stops before a request that no longer fits.
  let limit = null;
  try {
    limit = await openLimit('scan');
    let live;
    switch (state.phase) {
      case 'roles':
        live = await doRoles(state, limit);
        break;
      case 'members':
        live = await doMembers(state, limit);
        break;
      case 'directory':
        live = await doDirectory(state, limit);
        break;
      case 'issues':
        live = await doIssues(state, limit);
        break;
      case 'verify':
        live = await doVerify(state, limit);
        break;
      case 'finalize':
        live = await doFinalize(state);
        break;
      default:
        return await fail(state, `Unknown scan phase "${state.phase}"`);
    }
    // A cancel or a new scan landed while this slice ran: its scratch writes
    // would otherwise sit in storage for ever. (`null` is different: another
    // copy of this slice committed first and the run goes on, so nothing is
    // deleted.)
    if (live === false) await clearRun(state.run);
    return undefined;
  } catch (err) {
    // The hourly limit, or the share, before anything was collected (the
    // roles step): the cursor stays where it is and the scan waits. It is
    // never retried in place and never starts again from zero.
    if (mustWait(err)) {
      const live = await waitFor(state, {}, err);
      if (live === false) await clearRun(state.run);
      return undefined;
    }
    if (err.rateLimited) {
      return new InvocationError({
        retryAfter: err.retryAfter,
        retryReason: InvocationErrorCode.FUNCTION_UPSTREAM_RATE_LIMITED,
        retryData: { retry: true },
      });
    }
    // Nothing was committed, so a retry resumes from the last good cursor.
    // Bounded: a Jira outage should surface as a failed scan, not a scan that
    // spins for the whole retention window.
    const retries = event?.retryContext?.retryCount ?? 0;
    if (err.retryable && retries < MAX_TRANSIENT_RETRIES) {
      return new InvocationError({
        retryAfter: 15 * (retries + 1),
        retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
        retryData: { retry: true },
      });
    }
    return fail(state, String(err?.message ?? err));
  } finally {
    // What the slice spent goes to the site's count, whatever happened.
    await limit?.close();
  }
}

/**
 * Commit a patch only if this run is still the live one. A cancel that lands
 * mid-slice must win; without this check the slice would overwrite it with
 * its stale `status: 'running'` snapshot and carry on.
 *
 * Returns true when the patch was written, false when the run is over
 * (cancelled or replaced), and null when another copy of this slice has
 * already committed: queue events are delivered at least once, and two copies
 * can start before either commits. The late copy writes nothing and pushes
 * nothing.
 */
async function commit(state, patch, { requeue = true, delay = 0 } = {}) {
  const fresh = await getScanState();
  if (!fresh || fresh.run !== state.run || fresh.status !== 'running') {
    // This slice's scratch writes belong to a run nobody will finish.
    await clearRun(state.run);
    return false;
  }
  if ((fresh.seq ?? 0) !== (state.seq ?? 0)) return null;
  // The seq only moves when a new event is sent; a pause (rate limit) keeps
  // it, so the platform's retry of the same event is still accepted.
  const seq = requeue ? (fresh.seq ?? 0) + 1 : (fresh.seq ?? 0);
  const next = { ...fresh, ...patch, seq, paused: false };
  // A wait lasts only as long as a commit keeps it: the first slice that
  // reads again clears it.
  if (!patch.wait) delete next.wait;
  await setScanState(next);
  if (requeue) {
    try {
      // A wait for the hourly limit is slept in steps Forge allows (15
      // minutes at most), one event a step: no push per item.
      await queue.push({ body: { run: state.run, seq }, ...(delay > 0 ? { delayInSeconds: delay } : {}) });
    } catch (err) {
      // The cursor is saved, so nothing is lost. Forge refuses the push after
      // 1,000 in one chain; any other failure is treated the same. The run is
      // marked paused, and the page's status poll (a fresh chain) sends the
      // next event.
      await setScanState({
        ...next,
        paused: true,
        pauses: (next.pauses ?? 0) + 1,
        pauseReason: String(err?.message ?? err).slice(0, 300),
      });
    }
  }
  return true;
}

/**
 * A rate limit mid-slice: save what the slice collected so far, commit the
 * cursor without re-queueing, then rethrow so the handler asks the platform
 * to retry after Retry-After. The retry resumes from the committed cursor.
 *
 * Jira's hourly limit, or this site's share of it, is not a short pause: the
 * slice saves what it collected and its cursor in the same way, and the scan
 * waits (waitFor) instead of being retried in place.
 */
async function pause(state, patch, err) {
  if (mustWait(err)) return waitFor(state, patch, err);
  await commit(state, patch, { requeue: false });
  throw err;
}

/**
 * Save the patch with `wait: { until, why }` and queue the next event to
 * wake the scan once the wait is over (in steps of 15 minutes at most; a
 * wake-up before `until` asks Jira nothing). The scan carries on from this
 * cursor, so nothing already read is read again.
 */
function waitFor(state, patch, err) {
  const wait = { until: err.until, why: err.quota ? 'quota' : 'share' };
  return commit(state, { ...patch, wait }, { delay: waitStep(wait.until, now()) });
}

async function fail(state, error) {
  const fresh = await getScanState();
  if (!fresh || fresh.run !== state.run || fresh.status !== 'running') return;
  // A late copy of a slice must not fail a run that has moved on without it.
  if ((fresh.seq ?? 0) !== (state.seq ?? 0)) return;
  await setScanState({
    ...fresh,
    status: 'failed',
    error,
    finishedAt: new Date().toISOString(),
  });
  // Scratch data from a failed run has no further use; do not leave it behind.
  await clearRun(state.run);
}

// --- roles ------------------------------------------------------------------

/**
 * Pure: the access groups to list, each once, with every product it grants.
 * A group that grants two products used to be listed twice (2 points a member
 * each time); a member gets the same products either way.
 */
export function memberQueue(roles) {
  const byGroup = new Map();
  for (const r of roles ?? []) {
    for (const g of r.groups ?? []) {
      const entry = byGroup.get(g.groupId) ?? { groupId: g.groupId, groupName: g.name, products: [], startAt: 0 };
      if (!entry.products.includes(r.name)) entry.products.push(r.name);
      byGroup.set(g.groupId, entry);
    }
  }
  return [...byGroup.values()];
}

async function doRoles(state, limit) {
  let roles;
  try {
    roles = await fetchApplicationRoles(limit);
  } catch (err) {
    if (err.status === 401 || err.status === 403 || err.status === 404) {
      // Can't see licensing groups: degrade to the site directory and say so.
      return commit(state, {
        phase: 'directory',
        userSource: 'directory',
        warnings: [
          ...(state.warnings ?? []),
          'The app could not read which groups give each Jira product, so this list covers everyone in the site directory. It may include people who hold no Jira seat, and nobody on it can be reclaimed.',
        ],
        directoryCursor: 0,
      });
    }
    throw err;
  }

  if (!roles.length) {
    return commit(state, {
      phase: 'directory',
      userSource: 'directory',
      warnings: [
        ...(state.warnings ?? []),
        'Jira reported no product access groups, so this list covers everyone in the site directory. Nobody on it can be reclaimed.',
      ],
      directoryCursor: 0,
    });
  }

  const groupQueue = memberQueue(roles);

  return commit(state, {
    phase: 'members',
    userSource: 'roles',
    products: roles.map(({ groups, ...r }) => r),
    // Which group grants which products. Reclaim plans are built from this.
    groupsMeta: buildGroupsMeta(roles),
    groupQueue,
    usersFound: 0,
  });
}

// --- members ----------------------------------------------------------------

async function doMembers(state, limit) {
  const t0 = now();
  const groupQueue = [...(state.groupQueue ?? [])];
  const collected = [];

  let paused = null;
  for (let i = 0; i < SLICE.memberPages && groupQueue.length && !overBudget(t0); i++) {
    const head = groupQueue[0];
    let page;
    try {
      page = await fetchGroupMemberPage(head.groupId, head.startAt, limit);
    } catch (err) {
      if (err.rateLimited || mustWait(err)) {
        paused = err;
        break;
      }
      throw err;
    }
    // A queue saved by the earlier version has one entry per product (roleName).
    const products = head.products ?? [head.roleName];
    for (const u of page.users) {
      collected.push({ ...u, products, groups: [head.groupId] });
    }
    if (page.isLast) groupQueue.shift();
    else groupQueue[0] = { ...head, startAt: page.nextStartAt };
  }

  if (collected.length) await upsertUsers(state.run, collected);

  const usersFound = (state.usersFound ?? 0) + collected.length;
  const done = groupQueue.length === 0 && !paused;
  const patch = {
    groupQueue,
    usersFound,
    phase: done ? 'issues' : 'members',
    ...(done ? { issueToken: null, issuePages: 0, issuesScanned: 0 } : {}),
  };
  if (paused) return pause(state, patch, paused);
  return commit(state, patch);
}

// --- directory (fallback) ---------------------------------------------------

async function doDirectory(state, limit) {
  const t0 = now();
  let startAt = state.directoryCursor ?? 0;
  let isLast = false;
  const collected = [];

  let paused = null;
  for (let i = 0; i < SLICE.directoryPages && !overBudget(t0); i++) {
    let page;
    try {
      page = await fetchDirectoryPage(startAt, DIRECTORY_PAGE, limit);
    } catch (err) {
      if (err.rateLimited || mustWait(err)) {
        paused = err;
        break;
      }
      throw err;
    }
    for (const u of page.users) collected.push({ ...u, products: ['Jira'] });
    startAt = page.nextStartAt;
    if (page.isLast) {
      isLast = true;
      break;
    }
  }

  if (collected.length) await upsertUsers(state.run, collected);

  const patch = {
    directoryCursor: startAt,
    usersFound: (state.usersFound ?? 0) + collected.length,
    phase: isLast ? 'issues' : 'directory',
    ...(isLast ? { issueToken: null, issuePages: 0, issuesScanned: 0 } : {}),
  };
  if (paused) return pause(state, patch, paused);
  return commit(state, patch);
}

// --- issues (sweep) ---------------------------------------------------------

/**
 * Pure: should the sweep stop because it no longer pays? `recent` holds how
 * many new listed users each of the last pages proved active; `unproven` is
 * how many listed users no page has proved active yet.
 */
export function sweepNoLongerPays(recent, unproven) {
  if (unproven <= 0) return true;
  if ((recent ?? []).length < SWEEP_RECENT_PAGES) return false;
  const last = recent.slice(-SWEEP_RECENT_PAGES).reduce((a, b) => a + b, 0);
  return last < SWEEP_RECENT_PAGES * SWEEP_MIN_NEW_PER_PAGE;
}

/** The listed users, and those a sweep page already proved active: two reads per shard. */
async function sweepSets(run) {
  const listed = new Set();
  const proven = new Set();
  for (let s = 0; s < SHARDS; s++) {
    for (const id of Object.keys(await getShardUsers(run, s))) listed.add(id);
    for (const id of Object.keys(await getShardActive(run, s))) if (listed.has(id)) proven.add(id);
  }
  return { listed, proven };
}

async function doIssues(state, limit) {
  const t0 = now();
  let token = state.issueToken ?? null;
  let pages = state.issuePages ?? 0;
  let scanned = state.issuesScanned ?? 0;
  let recent = [...(state.sweepRecent ?? [])];
  let done = false;
  let truncated = false;
  const active = new Set();
  const { listed, proven } = await sweepSets(state.run);

  let paused = null;
  for (let i = 0; i < SLICE.issuePages && !overBudget(t0); i++) {
    let page;
    try {
      page = await fetchActivityPage(state.days, token, ISSUE_PAGE, limit);
    } catch (err) {
      if (err.rateLimited || mustWait(err)) {
        paused = err;
        break;
      }
      // A page token Jira no longer accepts (a long wait for the hourly
      // limit can outlast it) ends the sweep: everyone it did not prove
      // active is checked one by one, so the list is not affected.
      if (err.status === 400 && token) {
        done = true;
        break;
      }
      throw err;
    }
    let fresh = 0;
    for (const id of Object.keys(page.activity)) {
      active.add(id);
      if (listed.has(id) && !proven.has(id)) {
        proven.add(id);
        fresh += 1;
      }
    }
    recent = [...recent, fresh].slice(-SWEEP_RECENT_PAGES);
    scanned += page.count;
    pages += 1;
    token = page.nextPageToken;

    if (page.isLast) {
      done = true;
      break;
    }
    if (pages >= MAX_ISSUE_PAGES) {
      done = true;
      truncated = true;
      break;
    }
    if (sweepNoLongerPays(recent, listed.size - proven.size)) {
      done = true;
      break;
    }
  }

  if (active.size) await markActive(state.run, [...active]);

  const patch = {
    issueToken: token,
    issuePages: pages,
    issuesScanned: scanned,
    sweepRecent: recent,
    sweepTruncated: Boolean(state.sweepTruncated) || truncated,
    phase: done ? 'verify' : 'issues',
    ...(done ? { verifyShard: 0, verifyIndex: 0, verified: 0, dormantFound: 0, unchecked: 0 } : {}),
  };
  if (paused) return pause(state, patch, paused);
  return commit(state, patch);
}

// --- verify -----------------------------------------------------------------

/**
 * The admin-like names among ALL of a user's groups, read as the app (there
 * is no signed-in user in a background slice). The page uses them to show
 * "Can't reclaim" for anyone in an admin group, whatever that group grants.
 * null when Jira would not say; the reclaim step reads the groups again, live
 * and as the admin, and asks Jira whether the person is an administrator.
 */
async function readAdminGroups(accountId, limit) {
  const path = route`/rest/api/3/user/groups?accountId=${accountId}`;
  room(limit, USER_GROUPS_MOST);
  let res;
  try {
    res = await api.asApp().requestJira(path, { headers: { Accept: 'application/json' } });
  } catch (err) {
    err.retryable = true;
    throw err;
  }
  // The hourly limit throws QuotaError; a short 429 the rateLimited error.
  answer(res, limit);
  if (res.status >= 500) {
    limit?.add(1);
    const err = new Error(`Jira returned ${res.status}`);
    err.retryable = true;
    throw err;
  }
  if (!res.ok) {
    limit?.add(1);
    return null;
  }
  const rows = (await res.json()) ?? [];
  spend(limit, path, 'GET', rows);
  return adminGroupNames((Array.isArray(rows) ? rows : []).map((g) => g?.name));
}

/** Pure: a user's products in the order Jira lists the products, as the report has always shown them. */
export function inRoleOrder(products, roles) {
  const order = (roles ?? []).map((r) => r.name);
  const at = (p) => (order.includes(p) ? order.indexOf(p) : order.length);
  return [...(products ?? [])].sort((a, b) => at(a) - at(b));
}

/** The most one candidate can cost: every probe, and their groups. */
const CANDIDATE_MOST = VERIFY_MOST + USER_GROUPS_MOST;

/**
 * For every user the sweep could not vouch for, ask Jira directly. This is
 * exhaustive across all issues, so it is correct even when the sweep was
 * truncated — the sweep only decides how much verification is needed.
 */
async function doVerify(state, limit) {
  const t0 = now();
  let shard = state.verifyShard ?? 0;
  let index = state.verifyIndex ?? 0;
  let verified = state.verified ?? 0;
  let dormantFound = state.dormantFound ?? 0;
  let unchecked = state.unchecked ?? 0;
  let checked = 0;
  let paused = null;

  // Before anyone is checked, run the query once for the person who started
  // the scan. If Jira rejects it for them too (even without the work log
  // clause), it would reject it for everyone: say so now, with Jira's
  // message, rather than end with a list of people who were not checked.
  if (!state.queryChecked && state.startedBy) {
    try {
      await wasActiveWithin(state.startedBy, state.days, limit);
    } catch (err) {
      if (err.rateLimited || mustWait(err)) return pause(state, {}, err);
      if (err.status !== 400) throw err;
      await fail(state, err.message);
      return true;
    }
  }

  while (shard < SHARDS && checked < SLICE.verifyUsers && !overBudget(t0) && !paused) {
    const users = await getShardUsers(state.run, shard);
    const activeSet = await getShardActive(state.run, shard);
    const ids = Object.keys(users).sort();
    const dormantRows = [];

    while (index < ids.length && checked < SLICE.verifyUsers && !overBudget(t0)) {
      const accountId = ids[index];
      if (activeSet[accountId]) {
        index += 1;
        continue; // sweep already proved them active
      }

      let result;
      let adminGroups = null;
      try {
        // Room for everything this person can cost before the first probe,
        // so the share never stops a check half way: when it runs out, the
        // next person waits whole and nothing is read twice.
        room(limit, CANDIDATE_MOST);
        result = await verifyCandidate(accountId, state.days, limit);
        if (!result.active) adminGroups = await readAdminGroups(accountId, limit);
      } catch (err) {
        if (err.rateLimited || mustWait(err)) {
          // This user is checked again when the scan carries on. Only Jira's
          // own refusal can come between two probes of one person.
          paused = err;
          break;
        }
        if (err.status === 400) {
          // Jira rejected the query for this account, even without the work
          // log clause (removed since the listing, or an unusual id). Not
          // checked: counted and reported, never listed as inactive on a
          // guess, and so never offered for reclaim.
          result = { active: true, unchecked: true };
        } else {
          throw err;
        }
      }
      index += 1;
      checked += 1;
      verified += 1;
      if (result.unchecked) unchecked += 1;
      if (!result.active) {
        dormantFound += 1;
        dormantRows.push({
          accountId,
          products: inRoleOrder(users[accountId].products, state.products),
          groups: users[accountId].groups ?? [],
          ...(adminGroups?.length ? { adminGroups } : {}),
          bucket: result.bucket,
          label: result.label,
          severity: result.severity,
        });
      }
    }

    if (dormantRows.length) await appendDormant(state.run, shard, dormantRows);

    if (index >= ids.length) {
      shard += 1;
      index = 0;
    }
  }

  const done = shard >= SHARDS && !paused;
  const patch = {
    verifyShard: shard,
    verifyIndex: index,
    verified,
    dormantFound,
    unchecked,
    queryChecked: true,
    phase: done ? 'finalize' : 'verify',
  };
  if (paused) return pause(state, patch, paused);
  return commit(state, patch);
}

// --- finalize ---------------------------------------------------------------

async function doFinalize(state) {
  // Count seats from the stored user map so the total matches what was audited.
  let totalUsers = 0;
  const licensedByProduct = {};
  for (let s = 0; s < SHARDS; s++) {
    const users = await getShardUsers(state.run, s);
    for (const u of Object.values(users)) {
      totalUsers += 1;
      for (const p of u.products ?? []) licensedByProduct[p] = (licensedByProduct[p] ?? 0) + 1;
    }
  }

  const unchecked = state.unchecked ?? 0;
  const report = await buildReport(
    state.run,
    {
      days: state.days,
      // When the scan started: an action on a user from before this moment
      // says nothing about a row of this report.
      startedAt: state.startedAt ?? null,
      userSource: state.userSource ?? 'roles',
      products: state.products ?? [],
      groupsMeta: state.groupsMeta ?? {},
      licensedByProduct,
      totalUsers,
      activeUsers: totalUsers - (state.dormantFound ?? 0) - unchecked,
      unchecked,
      verified: state.verified ?? 0,
      issuesScanned: state.issuesScanned ?? 0,
      sweepTruncated: Boolean(state.sweepTruncated),
      warnings: [
        ...(state.warnings ?? []),
        ...(state.sweepTruncated ? [SWEEP_TRUNCATED_WARNING] : []),
        ...(unchecked ? [uncheckedWarning(unchecked)] : []),
      ],
    },
    {
      // Asked after the scratch data was read and before the report is
      // written: a late copy of this slice must not publish.
      confirm: async () => {
        const fresh = await getScanState();
        return Boolean(fresh && fresh.run === state.run && fresh.status === 'running' && (fresh.seq ?? 0) === (state.seq ?? 0));
      },
    }
  );
  if (!report) return null;

  const closed = await commit(
    state,
    { status: 'complete', phase: 'done', finishedAt: report.generatedAt },
    { requeue: false }
  );
  // The scratch data goes only once the report is out and the run is closed,
  // so a second copy of this slice never reads half-deleted data.
  if (closed === true) await clearRun(state.run);
  return closed;
}
