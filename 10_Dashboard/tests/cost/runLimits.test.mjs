/**
 * Monthly per-user limit on REAL benchmark runs. Reused reports are free.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { monthlyRunLimit, isExemptUser, countRunsThisMonth, usageFor, checkRunAllowed, DEFAULT_MONTHLY_LIMIT } from '../../lib/runLimits.js';

const NOW = Date.parse('2026-12-06T12:00:00.000Z');

test('monthlyRunLimit: default, explicit, unlimited (0) and bad values', () => {
  assert.equal(monthlyRunLimit({}), DEFAULT_MONTHLY_LIMIT);
  assert.equal(monthlyRunLimit({ MONTHLY_RUN_LIMIT_PER_USER: '5' }), 5);
  assert.equal(monthlyRunLimit({ MONTHLY_RUN_LIMIT_PER_USER: '0' }), null);
  assert.equal(monthlyRunLimit({ MONTHLY_RUN_LIMIT_PER_USER: '-3' }), DEFAULT_MONTHLY_LIMIT);
  assert.equal(monthlyRunLimit({ MONTHLY_RUN_LIMIT_PER_USER: 'lots' }), DEFAULT_MONTHLY_LIMIT);
});

test('isExemptUser reads a comma-separated list', () => {
  const env = { RUN_LIMIT_EXEMPT_USERS: 'user_owner, user_admin' };
  assert.equal(isExemptUser('user_admin', env), true);
  assert.equal(isExemptUser('user_other', env), false);
  assert.equal(isExemptUser(null, env), false);
});

test('countRunsThisMonth: counts every real run this month (retries too), skips other users, other months and reuses', () => {
  const requests = [
    { created_by: 'u1', items: [
      { run_log: ['2026-12-01T09:00:00Z', '2026-12-02T09:00:00Z', '2026-11-30T23:59:59Z'] },   // 2 this month (a retry counts)
      { reused_from: { request_id: 'x' }, started_at: '2026-12-03T09:00:00Z' },                    // reuse: free
      { started_at: '2026-12-04T09:00:00Z' },                                                      // legacy item, no run_log: 1
    ] },
    { created_by: 'u2', items: [{ run_log: ['2026-12-05T09:00:00Z'] }] },
  ];
  assert.equal(countRunsThisMonth(requests, 'u1', NOW), 3);
  assert.equal(countRunsThisMonth(requests, 'u2', NOW), 1);
  assert.equal(countRunsThisMonth(requests, null, NOW), 0);
});

function projectWith(requests) {
  const root = mkdtempSync(join(tmpdir(), 'limits-'));
  writeFileSync(join(root, 'Benchmark_Requests.json'), JSON.stringify({ _meta: {}, requests }));
  return root;
}

test('checkRunAllowed: allows under the limit, refuses at it with a plain message and the reset date', () => {
  const root = projectWith([{ created_by: 'u1', items: [{ run_log: ['2026-12-01T09:00:00Z', '2026-12-02T09:00:00Z'] }] }]);
  const env = { MONTHLY_RUN_LIMIT_PER_USER: '3' };
  const ok = checkRunAllowed(root, 'u1', 1, { now: NOW, env });
  assert.equal(ok.ok, true);
  assert.equal(ok.usage.remaining, 1);

  const tooMany = checkRunAllowed(root, 'u1', 2, { now: NOW, env });
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.error, /only 1 of your 3 monthly runs are left/);

  const full = checkRunAllowed(projectWith([{ created_by: 'u1', items: [{ run_log: ['2026-12-01T09:00:00Z', '2026-12-02T09:00:00Z', '2026-12-03T09:00:00Z'] }] }]), 'u1', 1, { now: NOW, env });
  assert.equal(full.ok, false);
  assert.match(full.error, /used all 3 benchmark runs/);
  assert.match(full.error, /1 Jan 2027/);
  assert.equal(full.usage.resets_at, '2027-01-01T00:00:00.000Z');
});

test('checkRunAllowed: needing 0 runs (everything reused) is always allowed', () => {
  const root = projectWith([{ created_by: 'u1', items: [{ run_log: ['2026-12-01T09:00:00Z'] }] }]);
  assert.equal(checkRunAllowed(root, 'u1', 0, { now: NOW, env: { MONTHLY_RUN_LIMIT_PER_USER: '1' } }).ok, true);
});

test('unlimited and exempt users are never refused', () => {
  const root = projectWith([{ created_by: 'u1', items: [{ run_log: Array(50).fill('2026-12-01T09:00:00Z') }] }]);
  assert.equal(checkRunAllowed(root, 'u1', 1, { now: NOW, env: { MONTHLY_RUN_LIMIT_PER_USER: '0' } }).ok, true);
  const exempt = usageFor(root, 'u1', { now: NOW, env: { MONTHLY_RUN_LIMIT_PER_USER: '5', RUN_LIMIT_EXEMPT_USERS: 'u1' } });
  assert.equal(exempt.exempt, true);
  assert.equal(exempt.limit, null);
});
