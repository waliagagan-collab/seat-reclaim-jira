import ResolverModule from '@forge/resolver';
import { Queue } from '@forge/events';
import {
  getScanState,
  setScanState,
  getReportMeta,
  getReportPage,
  getAllReportRows,
  getReportedIds,
  clearRun,
  getProtected,
  setProtected,
  newEntryId,
  saveEntry,
  dropEntry,
  noteRow,
  getEntry,
  getLogPage,
  getLatestFor,
  getSettings,
  saveSettings,
  markActionStarted,
  getReclaimRoles,
  setReclaimRoles,
} from './lib/store.js';
import { fetchUsersBulk, fetchApplicationRoles, wasActiveWithin, ACTIVITY_MOST, ROLES_MOST } from './lib/jira.js';
import { adminOnly, readOnly } from './lib/admin.js';
import { normaliseDays, isStale, licenseGate, licenseMessage } from './lib/scan.js';
import { normaliseSeatCosts, notListed, CLOSED_ACCOUNT_NAME } from './lib/ui.js';
import { decorate, protectedReasonFor } from './lib/decorate.js';
import {
  buildGroupsMeta,
  planReclaim,
  reasonText,
  adminGroupNames,
  fetchUserGroups,
  hasAdminister,
  removeFromGroups,
  freedProductsFrom,
  addToGroups,
  USER_GROUPS_MOST,
  ADMINISTER_MOST,
  GROUP_CHANGE_POINTS,
} from './lib/reclaim.js';
import { isWaiting, waitMessage, mustWait } from './lib/hourly-limit.js';
import { openLimit, room, stopOf, PRODUCT } from './lib/limit.js';

// Forge bundles this ESM file with webpack, and the CommonJS `@forge/resolver`
// arrives as a namespace object rather than the class. Take the default when
// one is present, so this works under either interop.
const Resolver = ResolverModule?.default ?? ResolverModule;

const resolver = new Resolver();

// Every resolver is admin-only. Defining through this helper means a new
// resolver can't be added without the check.
const define = (key, fn) => resolver.define(key, adminOnly(fn));
// A resolver wrapped in readOnly() only reads: for it a check that passed in
// the last two minutes is used instead of asking Jira again (lib/admin.js).
// Nothing that changes Jira, the app's settings or a scan is ever wrapped.
const queue = new Queue({ key: 'scan-queue' });

const EXPORT_LIMIT = 5000;
// A resolver call has a hard time limit, so reclaim runs in small batches and
// the page loops. Each user costs one read plus one call per group.
export const RECLAIM_BATCH = 3; // small, so a batch always finishes inside the resolver's 25 s limit
// A reclaim that started this recently for the same person is taken to be
// still running (a second click, a second tab). Older than this, it is not.
const IN_FLIGHT_MS = 60_000;
/**
 * The most one person in a reclaim can cost, in Atlassian's points: the live
 * activity check, their groups, the administrator question and a few group
 * changes (1 each). A batch does not start a person without this much room;
 * before the first change it checks again with the exact number of changes.
 */
export const PERSON_MOST = ACTIVITY_MOST + USER_GROUPS_MOST + ADMINISTER_MOST + 5 * GROUP_CHANGE_POINTS;
/** A live read of which group grants which product is used again for this long (see liveGroupsMeta). */
export const ROLES_FRESH_MS = 60_000;

const licenseRefusal = (context) => {
  const gate = licenseGate(context?.license, context?.environmentType);
  return gate.allowed
    ? null
    : { ok: false, unlicensed: true, error: licenseMessage(gate, context?.license) };
};

// --- scan ---------------------------------------------------------------------

define('startScan', async ({ payload, context }) => {
  // The frontend gates too, but a resolver can be invoked directly, so the
  // paid-app check is enforced here as well. Non-production is never blocked.
  const refused = licenseRefusal(context);
  if (refused) return refused;

  const days = normaliseDays(payload?.days);

  const existing = await getScanState();
  if (existing?.status === 'running' && !isStale(existing)) {
    return { ok: false, error: 'A scan is already running.' };
  }
  if (existing?.run) await clearRun(existing.run);

  const state = {
    run: `${Date.now()}`,
    status: 'running',
    phase: 'roles',
    days,
    // The activity query is tried for this person before anyone else is checked.
    startedBy: context?.accountId ?? null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    warnings: [],
    seq: 0,
  };
  await setScanState(state);

  try {
    await queue.push({ body: { run: state.run, seq: 0 } });
  } catch (err) {
    // The run is kept and marked paused; the page's status poll sends the
    // first event again.
    const paused = { ...state, paused: true, pauses: 1, pauseReason: String(err?.message ?? err).slice(0, 300) };
    await setScanState(paused);
    return { ok: true, state: paused };
  }
  return { ok: true, state };
});

/**
 * A run whose next event could not be queued waits, with its cursor saved,
 * marked `paused`. Forge refuses a push after 1,000 in one chain of events;
 * a call from the page starts a new chain, so the status poll is what carries
 * a paused run on. The flag is cleared before the push, while no slice is
 * running, so this write cannot collide with a slice's own.
 */
async function resumeScan(state) {
  const claimed = { ...state, paused: false };
  await setScanState(claimed);
  try {
    await queue.push({ body: { run: state.run, seq: state.seq ?? 0 } });
  } catch (err) {
    await setScanState({ ...claimed, paused: true, pauseReason: String(err?.message ?? err).slice(0, 300) });
  }
  return getScanState();
}

// The page's poll, every 15 seconds while a scan runs. It reads storage only
// (and the remembered administrator check): nothing from Jira.
define('getStatus', readOnly(async () => {
  let state = await getScanState();
  if (state?.status === 'running' && state.paused) state = await resumeScan(state);
  const report = await getReportMeta();
  const at = Date.now();
  // A scan waiting for Jira's hourly limit, in words: it carries on by itself.
  const waiting = state?.status === 'running' && isWaiting(state.wait, at);
  return {
    ok: true,
    state: state ?? null,
    stale: isStale(state, at),
    report: report ?? null,
    waitText: waiting ? waitMessage(PRODUCT, state.wait, at, 'The scan') : null,
  };
}));

define('getPage', readOnly(async ({ payload, context, screen }) => {
  const index = Math.max(0, Number(payload?.index) || 0);
  return { ok: true, index, rows: await decorate(await getReportPage(index), context, { screen }) };
}));

// `names: false` leaves names and emails out: the page asks for that after a
// reclaim or an undo, when it already has them (2 points a person otherwise).
define('getAllRows', readOnly(async ({ payload, context, screen }) => {
  const [meta, rows] = await Promise.all([getReportMeta(), getAllReportRows(EXPORT_LIMIT)]);
  return {
    ok: true,
    rows: await decorate(rows, context, { names: payload?.names !== false, screen }),
    limit: EXPORT_LIMIT,
    // Users the scan counted whose rows went when their accounts were closed.
    notListed: notListed(meta?.dormantCount, rows.length, EXPORT_LIMIT),
  };
}));

define('cancelScan', async () => {
  const state = await getScanState();
  if (state?.status === 'running') {
    await setScanState({ ...state, status: 'cancelled', finishedAt: new Date().toISOString() });
    await clearRun(state.run);
  }
  return { ok: true };
});

// --- settings -------------------------------------------------------------------

define('getSettings', readOnly(async () => ({ ok: true, settings: await getSettings() })));

define('saveSettings', async ({ payload }) => {
  const current = await getSettings();
  const settings = { ...current, seatCosts: normaliseSeatCosts(payload?.seatCosts) };
  return { ok: true, settings: await saveSettings(settings) };
});

// The review request is shown once per site, after the app has done something
// useful. Closing it is remembered here so no admin sees it again.
define('hideReviewPrompt', async () => {
  const current = await getSettings();
  await saveSettings({ ...current, reviewPromptHiddenAt: new Date().toISOString() });
  return { ok: true };
});

// --- seats --------------------------------------------------------------------

/**
 * Atlassian's own seat counts, read fresh. Shown before and after a reclaim.
 * Refused by Jira's hourly limit, it answers 'busy' with `stop`, and the page
 * does not start the run (see adminOnly).
 */
define('getSeatCounts', readOnly(async ({ screen }) => {
  const roles = await fetchApplicationRoles(screen);
  return {
    ok: true,
    at: new Date().toISOString(),
    products: roles.map((r) => ({ key: r.key, name: r.name, userCount: r.userCount })),
  };
}));

// --- protected list -------------------------------------------------------------

define('setProtected', async ({ payload, context }) => {
  const accountId = String(payload?.accountId ?? '');
  if (!accountId) return { ok: false, error: 'No account given.' };
  await setProtected(accountId, Boolean(payload?.protected), context?.accountId ?? null);
  return { ok: true };
});

// --- reclaim and undo -------------------------------------------------------------

/**
 * Which group grants which product, read live: groups added or renamed since
 * the scan would otherwise be missed, and the app would report a seat freed
 * that is not. A read from the last minute (ROLES_FRESH_MS) is used again, so
 * a run reads it about once a minute instead of once per batch of three; a
 * change Jira makes to its product groups in that minute is missed exactly as
 * one made a moment after a live read would be.
 *
 * When it cannot be read (Jira's hourly limit, a short "slow down", or any
 * other failure) this throws and the batch stops with nobody changed. It no
 * longer falls back to the scan's map: an access group added since the scan
 * would be missing from it, and History could then say a product was freed
 * while the person still holds it through the new group. Stopping keeps every
 * record true. (An answer that names no access group at all still uses the
 * scan's map, as before.)
 */
async function liveGroupsMeta(limit, meta) {
  const cached = await getReclaimRoles().catch(() => null);
  const age = Date.now() - Number(cached?.at);
  if (cached?.groupsMeta && age >= 0 && age < ROLES_FRESH_MS) return cached.groupsMeta;
  room(limit, ROLES_MOST);
  const roles = await fetchApplicationRoles(limit);
  if (!roles.length) return meta?.groupsMeta ?? {};
  const groupsMeta = buildGroupsMeta(roles);
  await setReclaimRoles(groupsMeta).catch(() => {});
  return groupsMeta;
}

const SLOW_DOWN_PERSON = 'Jira asked the app to slow down. Nothing was changed for this person.';

/**
 * Reclaim seats for up to RECLAIM_BATCH accounts. For each one: check they are
 * on the current list and still inactive, read their groups live, make sure
 * they are not an administrator, plan again against a live group map (the
 * scan is a snapshot), leave the planned groups as the signed-in admin, and
 * log exactly what changed.
 *
 * Jira's hourly limit: the batch is counted against the site's share for a
 * scan or a reclaim (lib/limit.js). Before the batch, and before each person,
 * the app checks there is room for everything that person can cost; before
 * the first group change it checks again for every change that person needs.
 * When the site's count or Jira says the limit is used up, the batch stops:
 * nobody is left half way, each person not reached gets a "Not processed"
 * line, and `stop` tells the page to end the run and when to try again. Only
 * Jira's own refusal between two group changes can leave a person partly
 * reclaimed; History records that as `partial`, group by group.
 */
define('reclaim', async ({ payload, context }) => {
  const refused = licenseRefusal(context);
  if (refused) return refused;

  const asked = Array.isArray(payload?.accountIds) ? payload.accountIds : [];
  const ids = [...new Set(asked.map(String))].slice(0, RECLAIM_BATCH);
  if (!ids.length) return { ok: false, error: 'No users selected.' };
  // The weekly personal data report does not erase while this may still be
  // running (busy in lib/personal-data.js). A note that cannot be written
  // only means the report does not wait.
  await markActionStarted().catch(() => {});

  const meta = await getReportMeta();
  // A reclaim works from the list a scan produced, never from an account ID
  // the page (or anyone calling this directly) happens to send.
  if (!meta) return { ok: false, error: 'There is no list yet. Run a scan first.' };

  const limit = await openLimit('scan');
  try {
    return await reclaimBatch(ids, meta, context, limit);
  } finally {
    await limit.close();
  }
});

async function reclaimBatch(ids, meta, context, limit) {
  const results = [];
  let retryAfter = null;
  let stop = null;
  const answerWith = () => ({
    ok: true,
    retryAfter,
    ...(stop ? { stop } : {}),
    // Names are not looked up here: the page has them (2 points a person saved).
    results: results.map((r) => ({ ...r, displayName: null })),
  });
  // Everyone from `from` on: the hourly limit stopped the batch before anything changed for them.
  const notProcessed = (from, err) => {
    stop = stopOf(err);
    for (const accountId of ids.slice(from)) results.push({ accountId, ok: false, notProcessed: true, error: stop.message });
  };

  // Before the batch: the site's count may already say the hourly limit, or
  // this site's share, is used up. Then nothing is read and nothing changed.
  try {
    room(limit, PERSON_MOST);
  } catch (err) {
    if (!mustWait(err)) throw err;
    notProcessed(0, err);
    return answerWith();
  }

  const [protectedList, reported, latest] = await Promise.all([getProtected(), getReportedIds(ids), getLatestFor(ids)]);

  let groupsMeta;
  try {
    groupsMeta = await liveGroupsMeta(limit, meta);
  } catch (err) {
    if (mustWait(err)) {
      notProcessed(0, err);
    } else if (err?.rateLimited) {
      // A short pause before anything changed: the page sends them again.
      retryAfter = Math.max(retryAfter ?? 0, err.retryAfter ?? 5);
      for (const accountId of ids) results.push({ accountId, ok: false, retry: true, error: SLOW_DOWN_PERSON });
    } else {
      const why = String(err?.message ?? err);
      for (const accountId of ids) {
        results.push({ accountId, ok: false, error: `Nothing was changed for this person: the app could not read which groups give each Jira product just now. ${why}` });
      }
    }
    return answerWith();
  }

  const days = normaliseDays(meta?.days);
  const me = context?.accountId;
  const skip = (accountId, reason) =>
    results.push({ accountId, ok: false, skipped: true, error: reasonText({ reclaimable: false, reason }) });

  for (let i = 0; i < ids.length; i++) {
    const accountId = ids[i];
    const at = new Date().toISOString();
    try {
      if (!reported.has(accountId)) {
        skip(accountId, 'not-on-list');
        continue;
      }
      // A second click or a second tab: the first call is still at work on
      // this person. The entry carries its own time, so nothing has to expire.
      const last = latest[accountId];
      if (last?.status === 'pending' && Date.now() - Date.parse(last.at) < IN_FLIGHT_MS) {
        skip(accountId, 'in-flight');
        continue;
      }
      // Room for everything this person can cost, before the first read.
      room(limit, PERSON_MOST);
      // The list may be weeks old. Someone who has used Jira since the scan is
      // no longer inactive, whatever the list says. A failed read throws: it
      // never counts as inactive.
      if (await wasActiveWithin(accountId, days, limit)) {
        skip(accountId, 'active-since-scan');
        continue;
      }
      const userGroups = await fetchUserGroups(accountId, limit);
      const plan = planReclaim({
        userGroupIds: userGroups.map((g) => g.groupId),
        groupsMeta,
        protectedReason: protectedReasonFor(accountId, protectedList, me),
        // Every group the person is in, not only the ones that grant a product.
        adminGroups: adminGroupNames(userGroups.map((g) => g.name)),
      });
      if (!plan.reclaimable) {
        results.push({ accountId, ok: false, skipped: true, error: reasonText(plan) });
        if (plan.reason === 'admin') await noteRow(accountId, 'blocked', reasonText(plan)).catch(() => {});
        continue;
      }
      // Room for the administrator question and every group change this
      // person needs, before the first change: the share never stops a person
      // half way. (Their reads are already counted.)
      room(limit, ADMINISTER_MOST + plan.remove.length * GROUP_CHANGE_POINTS);
      // Jira's own answer on whether this person is an administrator. Anything
      // but a clear "no" leaves them alone.
      const admin = await hasAdminister(accountId, limit);
      if (admin !== false) {
        const reason = admin === true ? 'jira-admin' : 'admin-unconfirmed';
        skip(accountId, reason);
        if (admin === true) await noteRow(accountId, 'blocked', reasonText({ reclaimable: false, reason })).catch(() => {});
        continue;
      }
      // The log entry is written BEFORE anything changes, as "pending", so a
      // timeout or dropped connection mid-way can never leave a removed group
      // with no record and no undo. It is updated once Jira has answered.
      const entry = {
        id: newEntryId(),
        type: 'reclaim',
        accountId,
        by: me ?? null,
        at,
        updatedAt: at,
        status: 'pending',
        freedProducts: [],
        keptProducts: plan.keptProducts,
        groups: plan.remove.map((g) => ({ groupId: g.groupId, name: g.name, products: g.products, ok: false, pending: true })),
        days: meta?.days ?? null,
      };
      await saveEntry(entry);

      const changes = await removeFromGroups(accountId, plan.remove, limit);
      const okCount = changes.filter((c) => c.ok).length;
      const unknownCount = changes.filter((c) => c.unknown).length;
      const failedChange = changes.find((c) => !c.ok);
      // Jira refused a group change for its hourly limit: the groups from
      // there on were not tried, and the batch stops after this person.
      const stoppedAt = changes.find((c) => c.quota);
      const nothingChanged = Boolean(stoppedAt) && okCount === 0 && unknownCount === 0;
      for (const c of changes) if (c.retryAfter) retryAfter = Math.max(retryAfter ?? 0, c.retryAfter);
      entry.groups = changes;
      entry.freedProducts = freedProductsFrom(changes, plan.keptProducts);
      entry.updatedAt = new Date().toISOString();
      entry.status = okCount === changes.length ? 'reclaimed' : okCount || unknownCount ? 'partial' : 'failed';
      let logged = true;
      try {
        if (entry.status === 'failed') {
          // Nothing was left and nothing is in doubt, so there is nothing to
          // undo: the reason goes on the person's row and History keeps only
          // real changes. A group managed by an identity provider will refuse
          // every time, so that row stops being offered.
          const everyRefusalIsIdp = changes.every((c) => c.idpManaged);
          try {
            await noteRow(accountId, everyRefusalIsIdp ? 'blocked' : 'failed', failedChange?.error ?? null);
            await dropEntry(entry);
          } catch {
            // The note or the removal could not be stored: keep the entry, as
            // "Not done", rather than leave it reading "Interrupted".
            await saveEntry(entry);
            logged = false;
          }
        } else {
          await saveEntry(entry);
        }
      } catch {
        logged = false;
      }
      if (stoppedAt) stop = stopOf(stoppedAt);
      results.push({
        accountId,
        ok: okCount === changes.length,
        partial: okCount > 0 && okCount < changes.length,
        // Refused for the hourly limit at the first group: nothing changed.
        ...(nothingChanged ? { notProcessed: true } : {}),
        // Jira asked for a pause before the first group: nothing changed, so
        // the page sends this person again after the wait.
        retry: changes.length > 0 && changes.every((c) => c.rateLimited),
        entryId: entry.status === 'failed' && logged ? null : entry.id,
        freedProducts: entry.freedProducts,
        groupsLeft: changes.filter((c) => c.ok).map((c) => c.name),
        error:
          !logged && okCount
            ? "The groups were left, but the change could not be written to History. Check the person's groups in Atlassian Administration."
            : nothingChanged
              ? stop.message
              : (failedChange?.error ?? null),
      });
      if (stoppedAt) {
        // Everyone after this person waits for the hour to turn.
        for (const accountIdLeft of ids.slice(i + 1)) results.push({ accountId: accountIdLeft, ok: false, notProcessed: true, error: stop.message });
        break;
      }
    } catch (err) {
      if (mustWait(err)) {
        // Jira's hourly limit (or this site's share of it) before anything
        // changed for this person. They, and everyone after them in the batch,
        // are not processed; the page ends the run and says when to try again.
        notProcessed(i, err);
        break;
      }
      if (err?.rateLimited) {
        // Jira asked for a pause before anything changed for this person.
        // They, and everyone after them in the batch, are handed back to the
        // page to send again after the wait.
        retryAfter = Math.max(retryAfter ?? 0, err.retryAfter ?? 5);
        for (const rest of ids.slice(i)) {
          results.push({ accountId: rest, ok: false, retry: true, error: SLOW_DOWN_PERSON });
        }
        break;
      }
      results.push({ accountId, ok: false, error: String(err?.message ?? err) });
    }
  }

  return answerWith();
}

/**
 * Put a user back in exactly the groups one reclaim removed. Deliberately not
 * behind the licence gate: a site whose subscription lapsed must still be able
 * to give people their access back.
 */
// Undo asks Jira whether the caller is an administrator every time (it is not
// wrapped in readOnly). Its group changes are counted as a screen action and never
// held back by the site's share: putting access back always goes ahead,
// unless Jira itself refuses for its hourly limit.
define('undo', async ({ payload, context, screen }) => {
  // As for reclaim: the personal data report waits while this may be running.
  await markActionStarted().catch(() => {});
  const entry = await getEntry(String(payload?.entryId ?? ''));
  if (!entry || entry.type !== 'reclaim') return { ok: false, error: 'That action was not found.' };
  if (entry.status === 'restored') return { ok: true, already: true };

  // Groups that were left, plus any whose removal got no answer or was
  // interrupted: adding someone who is still a member is harmless.
  const removed = (entry.groups ?? []).filter((g) => g.ok || g.unknown || g.pending);
  if (!removed.length) return { ok: false, error: 'That action changed nothing, so there is nothing to undo.' };
  const changes = await addToGroups(entry.accountId, removed, screen);
  const allBack = changes.every((c) => c.ok);
  const at = new Date().toISOString();
  const updated = {
    ...entry,
    status: allBack ? 'restored' : entry.status,
    updatedAt: at,
    restoredAt: allBack ? at : null,
    restoredBy: allBack ? (context?.accountId ?? null) : null,
    restoreErrors: allBack ? [] : changes.filter((c) => !c.ok).map((c) => `${c.name}: ${c.error}`),
  };
  await saveEntry(updated);
  return { ok: allBack, error: allBack ? null : updated.restoreErrors.join(' ') };
});

define('getHistory', readOnly(async ({ payload, screen }) => {
  const page = Math.max(0, Number(payload?.page) || 0);
  const { entries, total, pages } = await getLogPage(page);
  const people = await fetchUsersBulk(entries.flatMap((e) => [e.accountId, e.by, e.restoredBy]), screen);
  const name = (id) => (id ? (people[id]?.displayName ?? '(unknown)') : null);
  return {
    ok: true,
    page,
    pages,
    total,
    entries: entries.map((e) => ({
      ...e,
      displayName: name(e.accountId),
      // An admin whose account was closed: the personal data report cleared the ID.
      byName: e.byClosed ? CLOSED_ACCOUNT_NAME : name(e.by),
      restoredByName: e.restoredByClosed ? CLOSED_ACCOUNT_NAME : name(e.restoredBy),
    })),
  };
}));

export const handler = resolver.getDefinitions();
