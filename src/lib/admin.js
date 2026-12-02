import api, { route } from '@forge/api';
import { isQuotaRefusal, quotaFrom, nextHour, retryAfterMs, recallAdmin, rememberAdmin, spend, busyMessage } from './hourly-limit.js';
import { limitStore } from './store.js';
import { openLimit, busyRefusal, isBusy, notProcessedMessage, SHORT_BUSY_MESSAGE } from './limit.js';

/**
 * Server-side authorization for every resolver.
 *
 * The admin page is only rendered for Jira administrators, but a resolver
 * can be invoked directly, so where the module appears is not an
 * authorization control. Every resolver asks Jira, as the calling user,
 * whether that user holds the global ADMINISTER permission, and refuses
 * otherwise. Any failure to confirm (network, 5xx, odd response) refuses too.
 *
 * Two exceptions, both about Jira's limits, neither a way in:
 *   - A 429 on the check means Jira could not be asked just now, never "not
 *     an administrator": the answer is 'busy', with the wait, and the page
 *     says so instead of "Access denied".
 *   - A check that passed is remembered for two minutes (lib/hourly-limit.js:
 *     the key is a hash, the account ID is not stored). Only resolvers that
 *     only read (status, lists, settings, history, seat counts) may use it.
 *     Anything that changes Jira, changes the app's settings or starts or
 *     cancels work (reclaim, undo, protect, prices, scan) asks Jira every time.
 */

export const NOT_ADMIN_MESSAGE =
  'Only Jira administrators can use Seat Reclaim. Ask a Jira admin to open it.';
export const CHECK_FAILED_MESSAGE =
  'Could not confirm that you are a Jira administrator. Refresh the page and try again.';

/** Pure: a /mypermissions?permissions=ADMINISTER body -> is this a Jira admin? */
export const isJiraAdmin = (body) => body?.permissions?.ADMINISTER?.havePermission === true;

/**
 * Asks Jira as the calling user. Never throws.
 *   remembered  true for a resolver that only reads: a check that passed in
 *               the last two minutes is used instead of asking Jira again
 *   screen      the count of this call (the check costs 3 points)
 */
export async function checkAdmin(request, { remembered = false, screen = null } = {}) {
  const accountId = request?.context?.accountId ?? null;
  if (remembered && (await recallAdmin(limitStore, accountId, Date.now()))) return { allowed: true, remembered: true };
  try {
    const path = route`/rest/api/3/mypermissions?permissions=ADMINISTER`;
    const res = await api.asUser().requestJira(path, { headers: { Accept: 'application/json' } });
    if (res.status === 429) {
      const now = Date.now();
      const quota = isQuotaRefusal(res);
      // Noted on the count, so other work on this site sees the hourly limit too.
      try {
        screen?.signal?.(res);
      } catch {
        /* the refusal itself is handled below */
      }
      const until = quota ? (quotaFrom(res, now)?.until ?? nextHour(now)) : now + retryAfterMs(res);
      return { allowed: false, reason: 'busy', quota, until, waitMs: Math.max(0, until - now) };
    }
    if (res.status === 401 || res.status === 403) return { allowed: false, reason: 'not-admin' };
    if (!res.ok) return { allowed: false, reason: 'check-failed' };
    const body = await res.json();
    spend(screen, path, 'GET', body);
    if (!isJiraAdmin(body)) return { allowed: false, reason: 'not-admin' };
    await rememberAdmin(limitStore, accountId, Date.now());
    return { allowed: true };
  } catch {
    return { allowed: false, reason: 'check-failed' };
  }
}

/** The check for resolvers that only read: a check that passed in the last two minutes counts. */
export const checkAdminRead = (request, options = {}) => checkAdmin(request, { ...options, remembered: true });

const READS_ONLY = Symbol('reads only');

/**
 * Marks a resolver that only reads (status, lists, settings, history, seat
 * counts), so adminOnly lets it use a check that passed in the last two
 * minutes. Never for one that changes Jira, the app's settings or a scan.
 */
export const readOnly = (fn) => Object.assign(fn, { [READS_ONLY]: true });

/** Pure: the words for a check that could not ask Jira just now. */
export function busyText(gate) {
  if (gate?.quota) return busyMessage('Jira', gate.waitMs);
  return SHORT_BUSY_MESSAGE;
}

/**
 * Pure: the response a refused resolver returns. `gate` is the check's
 * answer, or only its reason. 'busy' is not a refusal of the person: the page
 * says Jira could not be asked just now and when to try again.
 */
export const refusal = (gate) => {
  const reason = typeof gate === 'string' ? gate : gate?.reason;
  if (reason === 'busy') {
    const quota = Boolean(gate?.quota);
    const waitMs = Math.max(0, Number(gate?.waitMs) || 0);
    return {
      ok: false,
      busy: true,
      quota,
      waitMs,
      error: busyText(gate),
      // What a reclaim run says for each person it could not get to.
      ...(quota ? { stop: { why: 'quota', until: gate.until, waitMs, message: notProcessedMessage('quota', waitMs) } } : {}),
    };
  }
  return {
    ok: false,
    forbidden: true,
    error: reason === 'not-admin' ? NOT_ADMIN_MESSAGE : CHECK_FAILED_MESSAGE,
  };
};

/**
 * Wraps a resolver so it runs only for a confirmed administrator. The call's
 * reads from Jira are counted as 'screen' (`request.screen`), and a resolver
 * that Jira's limits stopped answers 'busy' with the words for the page,
 * never a generic failure.
 */
export const adminOnly =
  (fn, check = fn?.[READS_ONLY] ? checkAdminRead : checkAdmin) =>
  async (request) => {
    const screen = await openLimit('screen');
    try {
      const gate = await check(request, { screen });
      if (gate?.allowed !== true) return refusal(gate);
      return await fn({ ...request, screen });
    } catch (err) {
      if (isBusy(err)) return busyRefusal(err);
      throw err;
    } finally {
      await screen.close();
    }
  };
