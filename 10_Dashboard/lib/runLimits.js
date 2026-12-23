/**
 * runLimits — a monthly cap on REAL benchmark runs per user, so one person
 * (or a loop) cannot run up the AI bill without bound.
 *
 * What counts: every real pipeline start of an item the user owns — first
 * runs and retries alike, because each one calls the AI providers. A reused
 * report (reportReuse.js) costs nothing and never counts.
 *
 * Env:
 *   MONTHLY_RUN_LIMIT_PER_USER  runs per user per calendar month (UTC).
 *                               Default 20. 0 = unlimited.
 *   RUN_LIMIT_EXEMPT_USERS      comma-separated userIds with no limit
 *                               (e.g. the platform owner).
 */
import { listRequests } from './requestsStore.js';

export const DEFAULT_MONTHLY_LIMIT = 20;

/** Runs allowed per user per month; null means unlimited. */
export function monthlyRunLimit(env = process.env) {
  const raw = env.MONTHLY_RUN_LIMIT_PER_USER;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_MONTHLY_LIMIT;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_MONTHLY_LIMIT;
  return n === 0 ? null : Math.floor(n);
}

export function isExemptUser(userId, env = process.env) {
  if (!userId) return false;
  return String(env.RUN_LIMIT_EXEMPT_USERS || '')
    .split(',').map(s => s.trim()).filter(Boolean)
    .includes(userId);
}

function monthBounds(now) {
  const d = new Date(now);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return { start, next };
}

/** Real runs of `userId`'s items that started in the current UTC month. */
export function countRunsThisMonth(requests, userId, now = Date.now()) {
  if (!userId) return 0;
  const { start, next } = monthBounds(now);
  const inMonth = (iso) => {
    const t = Date.parse(iso || '');
    return Number.isFinite(t) && t >= start && t < next;
  };
  let used = 0;
  for (const r of requests || []) {
    if (r.created_by !== userId) continue;
    for (const item of r.items || []) {
      if (Array.isArray(item.run_log)) used += item.run_log.filter(inMonth).length;
      // Runs from before run_log existed: count the last start once.
      else if (!item.reused_from && inMonth(item.started_at)) used += 1;
    }
  }
  return used;
}

/**
 * @returns {{ used: number, limit: number|null, remaining: number|null,
 *             resets_at: string, exempt: boolean }}
 */
export function usageFor(projectRoot, userId, { now = Date.now(), env = process.env, requests } = {}) {
  const exempt = isExemptUser(userId, env);
  const limit = exempt ? null : monthlyRunLimit(env);
  const used = countRunsThisMonth(requests || listRequests(projectRoot), userId, now);
  return {
    used,
    limit,
    remaining: limit === null ? null : Math.max(0, limit - used),
    resets_at: new Date(monthBounds(now).next).toISOString(),
    exempt,
  };
}

/**
 * Can `userId` start `needed` more real runs right now?
 * @returns {{ ok: boolean, usage: object, error?: string }}
 */
export function checkRunAllowed(projectRoot, userId, needed = 1, opts = {}) {
  const usage = usageFor(projectRoot, userId, opts);
  if (usage.limit === null || needed <= 0 || usage.used + needed <= usage.limit) {
    return { ok: true, usage };
  }
  const resets = new Date(usage.resets_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const error = usage.remaining === 0
    ? `You have used all ${usage.limit} benchmark runs for this month. The limit resets on ${resets}. Reused reports do not count toward it.`
    : `This needs ${needed} new run${needed === 1 ? '' : 's'}, but only ${usage.remaining} of your ${usage.limit} monthly runs are left (resets on ${resets}). Remove some companies or wait for the reset.`;
  return { ok: false, usage, error };
}
