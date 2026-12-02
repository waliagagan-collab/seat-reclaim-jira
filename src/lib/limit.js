import {
  SHARES,
  QuotaError,
  isQuotaRefusal,
  quotaFrom,
  nextHour,
  readSpent,
  openRun,
  mustWait,
  inMinutes,
  busyMessage,
} from './hourly-limit.js';
import { limitStore } from './store.js';

/**
 * How this app keeps to Jira's hourly limit, on top of lib/hourly-limit.js
 * (the shared kit, copied unchanged).
 *
 * Shares, per site per clock hour (UTC). The app uses the kit's own (SHARES):
 *   scan    20,000  a scan, and a reclaim run. Both are started by an
 *                   administrator who waits for them, and the page never runs
 *                   the two at once, so they share one part.
 *   screen  what is left of the site's 24,000: the administrator check, names,
 *                   seat counts, undo. A screen call is counted, never refused
 *                   because of the share.
 *   background 6,000, not used: nothing in this app reads Jira by itself (the
 *                   hourly personal data report makes no Jira call).
 * The pool is 65,000 for all sites together: three sites can scan or reclaim
 * in the same hour (3 x 20,000 = 60,000) and 5,000 is left for pages.
 */
export const APP_SHARES = SHARES;

export const PRODUCT = 'Jira';

/**
 * A count for one piece of work: 'scan' (a slice of a scan, one reclaim
 * batch) or 'screen' (one call from the page or the Rovo agent). Close it in
 * a finally. `blockedUntil`: the site's count already says the hourly limit is
 * used up (or nearly) until then; work that can wait does not start before.
 */
export async function openLimit(kind, now = () => Date.now()) {
  // A screen count is never refused, so it does not need to know.
  const spent = kind === 'screen' ? null : await readSpent(limitStore, now);
  const run = await openRun(limitStore, now, kind, APP_SHARES);
  run.blockedUntil = Number(spent?.until) > now() ? Number(spent.until) : 0;
  return run;
}

/**
 * Is there room for a request (or a group of them) that can cost `most`?
 * Throws QuotaError when the site's count or Jira itself said the hourly limit
 * is used up or nearly so, ShareError when this site has used its share. A
 * screen count, or no count, is never refused.
 */
export function room(limit, most = 1, now = () => Date.now()) {
  if (!limit || limit.kind === 'screen') return;
  const t = now();
  if (limit.blockedUntil > t) throw new QuotaError(limit.blockedUntil, t);
  if (limit.low?.()) throw new QuotaError(nextHour(t), t);
  limit.check(now, most);
}

/** Jira's short "slow down" 429: the error the app has always used for it. */
export function slowDown(res) {
  const err = new Error('Rate limited by Jira');
  err.rateLimited = true;
  err.retryAfter = Math.max(1, Number(res?.headers?.get?.('Retry-After')) || 5);
  return err;
}

/**
 * Every response from Jira comes here first. The hourly refusal throws
 * QuotaError (and the count notes it, so the site's count says the limit is
 * used up until then); it is never retried or slept on in place. Any other
 * 429 throws the short "slow down" error, handled as before. Other answers
 * only pass their signals on (the site's own quota, "nearly used up").
 */
export function answer(res, limit, now = () => Date.now()) {
  if (limit?.signal) limit.signal(res);
  else if (isQuotaRefusal(res)) throw new QuotaError(quotaFrom(res, now())?.until ?? nextHour(now()), now());
  if (res?.status === 429) throw slowDown(res);
}

/** Like answer, but hands the refusal back instead of throwing it: null when the response was not a 429. */
export function refusalOf(res, limit) {
  try {
    answer(res, limit);
    return null;
  } catch (err) {
    if (mustWait(err) || err?.rateLimited) return err;
    throw err;
  }
}

/** Why work stopped for the hourly limit, for the page: { why, until, waitMs, message }. */
export function stopOf(err, now = Date.now()) {
  const why = err?.share ? 'share' : 'quota';
  const until = Number(err?.until) || nextHour(now);
  const waitMs = Math.max(0, until - now);
  return { why, until, waitMs, message: notProcessedMessage(why, waitMs) };
}

/** The line for each person a reclaim run did not get to because of the hourly limit. */
export function notProcessedMessage(why, waitMs) {
  const cause = why === 'share' ? "this site has used its share of Jira's hourly limit for this app" : `${PRODUCT}'s hourly limit for this app is used up`;
  return `Not processed: ${cause}. Nothing was changed for this person. Try again ${inMinutes(waitMs)}.`;
}

/** A group a reclaim stopped before, because Jira refused for the hourly limit. */
export function groupStoppedMessage(waitMs) {
  return `${PRODUCT}'s hourly limit for this app is used up, so the app stopped before this group. Nothing was changed for this group; try again ${inMinutes(waitMs)}.`;
}

/** A group an undo could not put back, because Jira refused for the hourly limit. */
export function groupNotBackMessage(waitMs) {
  return `${PRODUCT}'s hourly limit for this app is used up, so this group was not put back yet. Try again ${inMinutes(waitMs)}.`;
}

export const SHORT_BUSY_MESSAGE = 'Jira asked the app to slow down. Try again in a minute.';

/** What a screen call answers when Jira could not be asked just now. Never "Access denied". */
export function busyRefusal(err, now = Date.now()) {
  if (mustWait(err)) {
    const stop = stopOf(err, now);
    const error =
      stop.why === 'share'
        ? `This site has used its share of Jira's hourly limit for this app. Try again ${inMinutes(stop.waitMs)}.`
        : busyMessage(PRODUCT, stop.waitMs);
    return { ok: false, busy: true, quota: stop.why === 'quota', waitMs: stop.waitMs, error, stop };
  }
  const waitMs = Math.max(1, Number(err?.retryAfter) || 5) * 1000;
  return { ok: false, busy: true, quota: false, waitMs, error: SHORT_BUSY_MESSAGE };
}

/** True for the errors a screen call answers with busyRefusal. */
export const isBusy = (err) => mustWait(err) || Boolean(err?.rateLimited);
