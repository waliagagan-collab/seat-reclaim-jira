/**
 * Pure helpers for the admin page: seat prices, the yearly-cost summary,
 * search and filters, and the scan progress estimate. No Forge imports, so
 * the same rules run in the browser, in resolvers and under plain Node tests.
 */

export const MAX_SEAT_PRICE = 1_000_000;
export const MAX_PRICED_PRODUCTS = 20;

/**
 * Pure: whatever the page sends -> { productName: price } with only sane,
 * positive numbers. Anything else is dropped rather than stored.
 */
export function normaliseSeatCosts(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [rawName, rawValue] of Object.entries(input)) {
    if (Object.keys(out).length >= MAX_PRICED_PRODUCTS) break;
    const name = String(rawName).trim().slice(0, 100);
    const value = Number(String(rawValue ?? '').replace(/[, ]/g, ''));
    if (!name || !Number.isFinite(value) || value <= 0 || value > MAX_SEAT_PRICE) continue;
    out[name] = Math.round(value * 100) / 100;
  }
  return out;
}

/**
 * Pure: inactive seats per product x the yearly price of one seat.
 * Returns null when no priced product has inactive seats, so the page can
 * ask for prices instead of showing a misleading zero.
 */
export function yearlySaving(inactiveByProduct, seatCosts) {
  let total = 0;
  let priced = false;
  for (const [product, count] of Object.entries(inactiveByProduct ?? {})) {
    const price = Number(seatCosts?.[product]);
    if (!(price > 0) || !(count > 0)) continue;
    total += count * price;
    priced = true;
  }
  return priced ? Math.round(total) : null;
}

/** Pure: whole-number money with thousands separators. */
export const fmtMoney = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');

const norm = (s) => String(s ?? '').toLowerCase();

/**
 * Pure: search and filters over the full list.
 *   query   - matches display name or email, case-insensitive
 *   product - keep rows holding this product (null = all)
 *   band    - keep rows in this inactivity band (null = all)
 */
export function filterRows(rows, { query = '', product = null, band = null } = {}) {
  const q = norm(query).trim();
  return (rows ?? []).filter(
    (r) =>
      (!q || norm(r.displayName).includes(q) || norm(r.email).includes(q)) &&
      (!product || (r.products ?? []).includes(product)) &&
      (!band || r.bucket === band)
  );
}

/** Pure: the inactivity bands present, longest-inactive first, for the band filter. */
export function bandOptions(rows) {
  const seen = new Map();
  for (const r of rows ?? []) {
    if (r?.bucket && !seen.has(r.bucket)) seen.set(r.bucket, { value: r.bucket, label: r.label ?? r.bucket, severity: r.severity ?? 0 });
  }
  return [...seen.values()]
    .sort((a, b) => b.severity - a.severity || a.label.localeCompare(b.label))
    .map(({ value, label }) => ({ value, label }));
}

const SHARDS = 16; // matches store.js; verify walks the shards in order

/**
 * Pure: how far along a scan is, for the progress bar. Listing users and the
 * activity sweep have no known total, so they show as indeterminate; the
 * per-user check walks a fixed number of shards, so it shows real progress.
 */
export function scanProgress(state) {
  switch (state?.phase) {
    case 'roles':
      return { value: 0.02, indeterminate: true };
    case 'members':
    case 'directory':
      return { value: 0.1, indeterminate: true };
    case 'issues':
    case 'content':
      return { value: 0.3, indeterminate: true };
    case 'verify': {
      const done = Math.min(SHARDS, Math.max(0, Number(state.verifyShard) || 0));
      return { value: 0.5 + 0.45 * (done / SHARDS), indeterminate: false };
    }
    case 'finalize':
      return { value: 0.97, indeterminate: false };
    default:
      return { value: 0, indeterminate: true };
  }
}

/**
 * Pure: show the one-time request for a Marketplace review? Only once the app
 * has shown its value (`earned`: a report with at least one inactive user, or
 * a seat actually freed), and never again after an admin closes it. Closing
 * is remembered per site in settings, so the prompt is seen once, not once
 * per admin.
 */
export const showReviewPrompt = ({ earned, hidden }) => Boolean(earned) && !hidden;

/**
 * Pure: the status shown for a row: what happened last, or whether it can be
 * reclaimed. `lastAction` is the newest History entry for the person, or a
 * note left by a try that changed nothing (status 'blocked' or 'failed').
 */
export function rowStatus(u) {
  const last = u.lastAction?.status;
  if (last === 'reclaimed') return { text: 'Reclaimed', appearance: 'success' };
  if (last === 'pending') return { text: 'Interrupted', appearance: 'moved' };
  if (last === 'partial') return { text: 'Partly reclaimed', appearance: 'moved' };
  if (u.isProtected) return { text: 'Protected', appearance: 'default' };
  if (!u.reclaimable || last === 'blocked') return { text: 'Can’t reclaim', appearance: 'default' };
  return { text: 'Ready', appearance: 'inprogress' };
}

/**
 * Pure: can this row be ticked? A partly reclaimed user still has groups to
 * leave, so they stay selectable. An interrupted reclaim (no answer) is
 * sorted out from History first. 'blocked' is a try that found the app cannot
 * reclaim this person at all: an administrator, or a group managed by an
 * identity provider.
 */
export const canSelect = (u) =>
  Boolean(u.reclaimable) &&
  !u.isProtected &&
  u.lastAction?.status !== 'reclaimed' &&
  u.lastAction?.status !== 'pending' &&
  u.lastAction?.status !== 'blocked';

/** Pure: the small line under a row's status: why it can't be reclaimed, or what the last try said. */
export function rowNote(u) {
  if (u.lastAction?.status === 'blocked') return u.lastAction.reason ?? null;
  if (!u.reclaimable || u.pending) return u.reason ?? null;
  if (u.lastAction?.status === 'failed' && u.lastAction.reason) return `Last try: ${u.lastAction.reason}`;
  return null;
}

/**
 * Pure: how many users the scan counted are no longer on its list. The
 * weekly personal data report takes out the row of an account Atlassian says
 * was closed, and leaves the totals as the scan counted them. `limit` is the
 * most rows that were read: a list cut there says nothing.
 */
export function notListed(dormantCount, rowsRead, limit = null) {
  const read = Number(rowsRead) || 0;
  const gap = (Number(dormantCount) || 0) - read;
  if (!(gap > 0) || (limit !== null && read >= limit)) return 0;
  return gap;
}

/** Pure: what the page says about users no longer listed. */
export function notListedText(n) {
  if (!(n > 0)) return '';
  return n === 1
    ? '1 user counted in this scan is no longer listed: their Atlassian account was closed. The totals are from the scan; the next scan counts again.'
    : `${n} users counted in this scan are no longer listed: their Atlassian accounts were closed. The totals are from the scan; the next scan counts again.`;
}

/**
 * What History and the Rovo agent show for an admin whose Atlassian account
 * was closed: the weekly personal data report cleared their account ID from
 * the entry and marked it (byClosed, restoredByClosed).
 */
export const CLOSED_ACCOUNT_NAME = 'Closed account';

/** How often a person Jira asked to wait for is sent again in one reclaim run. */
export const RECLAIM_RESENDS = 2;

/**
 * Pure: what the page does with the answer to one reclaim batch.
 *   results  lines for the outcome
 *   again    people to send again (Jira asked for a short pause; at most twice each)
 *   waitMs   how long to wait before the next batch (a short pause only, at most a minute)
 *   stop     { message, waitMs } when Jira's hourly limit (or this site's share) ended
 *            the run: every person still waiting gets stop.message as their line,
 *            and nobody is sent again until the time has passed
 *   end      the run cannot go on for anyone (no licence, not an administrator)
 * `tries` counts the resends per person and is updated.
 */
export function reclaimStep(res, batch, tries = {}) {
  const out = { results: [], again: [], waitMs: 0, stop: null, end: false };
  const resend = (accountId, line) => {
    if ((tries[accountId] = (tries[accountId] ?? 0) + 1) <= RECLAIM_RESENDS) out.again.push(accountId);
    else out.results.push(line);
  };
  if (!res?.ok) {
    if (res?.stop) {
      out.stop = res.stop;
      out.results.push(...batch.map((accountId) => ({ accountId, ok: false, notProcessed: true, error: res.stop.message })));
    } else if (res?.busy) {
      // The administrator check could not ask Jira just now: nothing was done.
      for (const accountId of batch) resend(accountId, { accountId, ok: false, error: res.error });
      out.waitMs = Math.min(60_000, Number(res.waitMs) || 5000);
    } else {
      out.results.push(...batch.map((accountId) => ({ accountId, ok: false, error: res?.error })));
      out.end = Boolean(res?.unlicensed || res?.forbidden);
    }
    return out;
  }
  for (const r of res.results ?? []) {
    // Jira asked for a pause before anything changed for this person: they go
    // back in the queue, at most twice.
    if (r.retry) resend(r.accountId, r);
    else out.results.push(r);
  }
  if (res.stop) out.stop = res.stop;
  else if (res.retryAfter) out.waitMs = Math.min(60, Number(res.retryAfter) || 5) * 1000;
  return out;
}

/** Pure: the line for a person the run did not get to because it stopped for the hourly limit. */
export const notReached = (accountId, stop) => ({ accountId, ok: false, notProcessed: true, error: stop?.message ?? null });

/**
 * Pure: rows read again without names (after a reclaim or an undo), with the
 * names and emails the page already has. null when a row has no known name,
 * so the page reads the list again with names.
 */
export function withKnownNames(rows, known) {
  const byId = new Map((known ?? []).map((r) => [r.accountId, r]));
  const out = [];
  for (const r of rows ?? []) {
    const k = byId.get(r.accountId);
    if (!k || k.displayName === undefined) return null;
    out.push({ ...r, displayName: k.displayName, email: k.email ?? null });
  }
  return out;
}
