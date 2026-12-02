import { checkAdminRead, refusal } from './lib/admin.js';
import { getReportMeta, getAllReportRows, getSettings, getLogPage } from './lib/store.js';
import { fetchUsersBulk, fetchApplicationRoles } from './lib/jira.js';
import { decorate } from './lib/decorate.js';
import { openLimit, busyRefusal, isBusy } from './lib/limit.js';
import {
  NO_REPORT,
  listOptions,
  filterCandidates,
  reclaimSummary,
  listAnswer,
  historyLine,
  historyLimit,
  closedAccounts,
} from './lib/agent.js';

/**
 * Rovo agent actions. Every one is read-only and runs only for a confirmed
 * Jira administrator, checked as the calling user exactly like the page's
 * resolvers. Nothing here can reclaim or undo: those stay on the page, behind
 * a confirmation. Inputs come from a language model, so they are never trusted
 * for anything but filtering.
 *
 * Jira's hourly limit: they only read, so a check that passed in the last two
 * minutes counts, and what they read is counted as 'screen'. When Jira could
 * not be asked just now the answer says so, and when to try again.
 */

const ROW_LIMIT = 5000;

// The page marks "this is you" from the caller's account ID; Rovo passes it in
// the action context, so the agent applies the same rule.
// Agent functions get the caller as `context.principal`; resolvers as `context.accountId`.
const caller = (payload, context) => ({
  accountId: context?.principal?.accountId ?? context?.accountId ?? payload?.context?.accountId,
});

const action = (fn) => async (payload, context) => {
  const screen = await openLimit('screen');
  try {
    const gate = await checkAdminRead({ context: caller(payload, context) }, { screen });
    if (gate?.allowed !== true) return refusal(gate).error;
    return await fn(payload ?? {}, context, screen);
  } catch (err) {
    if (isBusy(err)) return busyRefusal(err).error;
    console.error('agent action failed:', err?.message ?? String(err));
    return 'Seat Reclaim could not read its data just now. Try again in a minute, or open the app in Jira settings → Apps.';
  } finally {
    await screen.close();
  }
};

// Totals and reasons need no names, so none are looked up.
export const getReclaimSummary = action(async (payload, context, screen) => {
  const meta = await getReportMeta();
  if (!meta) return NO_REPORT;
  const [rows, settings, roles] = await Promise.all([
    getAllReportRows(ROW_LIMIT).then((r) => decorate(r, caller(payload, context), { names: false })),
    getSettings(),
    fetchApplicationRoles(screen).catch(() => null),
  ]);
  return { ...reclaimSummary(meta, rows, settings, roles, payload.product), ...closedAccounts(meta, rows.length, ROW_LIMIT) };
});

// Names are looked up only for the users a search has to look through, or,
// with no search, for the users shown.
export const listReclaimCandidates = action(async (payload, context, screen) => {
  const meta = await getReportMeta();
  if (!meta) return NO_REPORT;
  const opts = listOptions(payload);
  const rows = await decorate(await getAllReportRows(ROW_LIMIT), caller(payload, context), { names: false });
  const matching = filterCandidates(rows, { ...opts, search: '' });
  const named = opts.search ? matching : matching.slice(0, opts.limit);
  const people = await fetchUsersBulk(named.map((u) => u.accountId), screen);
  const withNames = (u) => ({ ...u, displayName: people[u.accountId]?.displayName ?? '(unknown)', email: people[u.accountId]?.email ?? null });
  const found = opts.search ? filterCandidates(matching.map(withNames), opts) : matching.map((u, i) => (i < opts.limit ? withNames(u) : u));
  return { ...listAnswer(meta, opts, found), ...closedAccounts(meta, rows.length, ROW_LIMIT) };
});

export const getReclaimHistory = action(async (payload, context, screen) => {
  const { entries, total } = await getLogPage(0, historyLimit(payload));
  if (!entries.length) return 'No seats have been reclaimed with Seat Reclaim on this site yet.';
  const people = await fetchUsersBulk(entries.flatMap((e) => [e.accountId, e.by, e.restoredBy]), screen);
  const name = (id) => (id ? (people[id]?.displayName ?? '(unknown)') : null);
  return { totalActions: total, shown: entries.length, actions: entries.map((e) => historyLine(e, name)) };
});
