/**
 * Report reuse: a recent report for the same company + feature + scope is
 * served instead of paying for a new AI run — and only then.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  findReusableReport, applyReuse, removeCompanySection, extractCompanySection,
  plannedRealRuns, reuseWindowDays, clearCompanySection,
} from '../../lib/reportReuse.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-06T12:00:00.000Z');

function section(company, slug, url, requestId) {
  return [
    `## ${company}`, '',
    `<!-- benchmark-target: company=${company} | slug=${slug} | url=${url} | feature=Homepage | request=${requestId} -->`, '',
    '**Feature:** Homepage', '**Evidence source:** OBSERVED', '**Feature found:** Yes',
    `**Analyzed company:** ${company}`, '**Benchmarked at:** 2026-12-01T10:00:00.000Z', '',
    '## What was observed', `${company} homepage text.`, '', '---', '',
  ].join('\n');
}

function request(id, { feature = 'Homepage', scope = ['Web'], items, notes = '', cancelled = false, created_by = 'user_a' }) {
  return { id, created_at: new Date(NOW - 10 * DAY).toISOString(), created_by, benchmark_type: 'Feature Benchmark', feature, scope, notes, cancelled, status: 'complete', items };
}

function item(slug, name, { completedDaysAgo = 1, stage = 'completed', url = `https://www.${slug}.com/`, reused_from } = {}) {
  return { slug, name, url, stage, completed_at: new Date(NOW - completedDaysAgo * DAY).toISOString(), ...(reused_from ? { reused_from } : {}) };
}

let root;
function workspace(requests, reports = {}) {
  root = mkdtempSync(join(tmpdir(), 'reuse-'));
  writeFileSync(join(root, 'Benchmark_Requests.json'), JSON.stringify({ _meta: {}, requests }, null, 2));
  for (const [rel, text] of Object.entries(reports)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}
const rep = (id, feature = 'homepage') => `02_Benchmark_Repository/_Feature_Benchmarks/${feature}/${id}.md`;
const header = '# Feature Benchmark — Homepage\n\n';

beforeEach(() => { delete process.env.REPORT_REUSE_DAYS; });

test('finds a recent matching report and picks the newest', () => {
  workspace([
    request('req_old', { items: [item('booking', 'Booking.com', { completedDaysAgo: 5 })] }),
    request('req_new', { items: [item('booking', 'Booking.com', { completedDaysAgo: 2 })] }),
  ], {
    [rep('req_old')]: header + section('Booking.com', 'booking', 'https://www.booking.com/', 'req_old'),
    [rep('req_new')]: header + section('Booking.com', 'booking', 'https://www.booking.com/', 'req_new'),
  });
  const src = findReusableReport(root, { feature: 'Homepage', scope: ['Web'], slug: 'booking', url: 'https://booking.com/', now: NOW, days: 30 });
  assert.equal(src.requestId, 'req_new');
  assert.match(src.section, /^## Booking\.com/);
});

test('does not reuse across a different scope, slug, host, age, or a cancelled / dev / reused source', () => {
  workspace([
    request('r_scope', { scope: ['AI only'], items: [item('booking', 'Booking.com')] }),
    request('r_old', { items: [item('booking', 'Booking.com', { completedDaysAgo: 45 })] }),
    request('r_cancel', { cancelled: true, items: [item('booking', 'Booking.com')] }),
    request('r_dev', { notes: 'smoke test run', items: [item('booking', 'Booking.com')] }),
    request('r_reused', { items: [item('booking', 'Booking.com', { reused_from: { request_id: 'x' } })] }),
    request('r_failed', { items: [item('booking', 'Booking.com', { stage: 'failed' })] }),
    request('r_host', { items: [item('booking', 'Booking.com', { url: 'https://booking.example.org/' })] }),
  ], Object.fromEntries(['r_scope', 'r_old', 'r_cancel', 'r_dev', 'r_reused', 'r_failed', 'r_host']
    .map(id => [rep(id), header + section('Booking.com', 'booking', 'https://www.booking.com/', id)])));
  const src = findReusableReport(root, { feature: 'Homepage', scope: ['Web'], slug: 'booking', url: 'https://www.booking.com/', now: NOW, days: 30 });
  assert.equal(src, null);
});

test('scope order and feature spelling do not matter', () => {
  workspace([request('r1', { feature: 'AI Chat', scope: ['Web', 'AI only'], items: [item('mindtrip', 'Mindtrip')] })],
    { [rep('r1', 'ai_chat')]: '# x\n\n' + section('Mindtrip', 'mindtrip', 'https://mindtrip.ai/', 'r1') });
  const src = findReusableReport(root, { feature: 'ai chat', scope: ['AI only', 'Web'], slug: 'mindtrip', now: NOW, days: 30 });
  assert.equal(src?.requestId, 'r1');
});

test('a missing report file or a missing company section is never reused', () => {
  workspace([
    request('r_nofile', { items: [item('booking', 'Booking.com')] }),
    request('r_nosection', { items: [item('booking', 'Booking.com')] }),
  ], { [rep('r_nosection')]: header + section('Agoda', 'agoda', 'https://www.agoda.com/', 'r_nosection') });
  assert.equal(findReusableReport(root, { feature: 'Homepage', scope: ['Web'], slug: 'booking', now: NOW, days: 30 }), null);
});

test('REPORT_REUSE_DAYS=0 turns reuse off; bad values fall back to 30', () => {
  process.env.REPORT_REUSE_DAYS = '0';
  assert.equal(reuseWindowDays(), 0);
  process.env.REPORT_REUSE_DAYS = 'abc';
  assert.equal(reuseWindowDays(), 30);
  delete process.env.REPORT_REUSE_DAYS;
  assert.equal(reuseWindowDays(), 30);
  workspace([request('r1', { items: [item('booking', 'Booking.com')] })],
    { [rep('r1')]: header + section('Booking.com', 'booking', 'https://www.booking.com/', 'r1') });
  assert.equal(findReusableReport(root, { feature: 'Homepage', scope: ['Web'], slug: 'booking', now: NOW, days: 0 }), null);
});

test('applyReuse writes a re-targeted section with a visible note and copies evidence', async () => {
  workspace([
    request('r_src', { items: [item('booking', 'Booking.com')] }),
    request('r_new', { items: [{ slug: 'booking', name: 'Booking.com', stage: 'queued' }] }),
  ], { [rep('r_src')]: header + section('Booking.com', 'booking', 'https://www.booking.com/', 'r_src') });
  const cache = join(root, '03_Screenshots', '_evidence_cache', 'r_src');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, '01_step.png'), 'png');

  const src = findReusableReport(root, { feature: 'Homepage', scope: ['Web'], slug: 'booking', now: NOW, days: 30 });
  const req = request('r_new', { items: [{ slug: 'booking', name: 'Booking.com', stage: 'queued' }] });
  const out = await applyReuse(root, { request: req, item: req.items[0], source: src });

  const md = readFileSync(join(root, out.reportPath), 'utf8');
  assert.match(md, /request=r_new \| reused_from=r_src/);
  assert.doesNotMatch(md, /request=r_src\b(?! \|)/);
  assert.match(md, /\*\*Reused report:\*\* copied from the run completed on/);
  assert.match(md, /\*\*Benchmarked at:\*\* 2026-12-01T10:00:00\.000Z/);   // true capture time kept
  assert.equal(out.evidenceFiles, 1);
  assert.ok(existsSync(join(root, '03_Screenshots', '_evidence_cache', 'r_new', '01_step.png')));

  // Applying twice never duplicates the company's section.
  await applyReuse(root, { request: req, item: req.items[0], source: src });
  const again = readFileSync(join(root, out.reportPath), 'utf8');
  assert.equal((again.match(/^## Booking\.com/gm) || []).length, 1);
});

test('removeCompanySection / clearCompanySection keep every other company intact', async () => {
  const md = header
    + section('Booking.com', 'booking', 'https://www.booking.com/', 'r1')
    + section('Agoda', 'agoda', 'https://www.agoda.com/', 'r1');
  const out = removeCompanySection(md, 'booking');
  assert.equal(extractCompanySection(out, 'booking'), null);
  assert.match(extractCompanySection(out, 'agoda'), /^## Agoda/);

  workspace([request('r1', { items: [item('booking', 'Booking.com'), item('agoda', 'Agoda')] })], { [rep('r1')]: md });
  assert.equal(await clearCompanySection(root, { request: { id: 'r1', feature: 'Homepage' }, slug: 'booking' }), true);
  const left = readFileSync(join(root, rep('r1')), 'utf8');
  assert.equal(extractCompanySection(left, 'booking'), null);
  assert.ok(extractCompanySection(left, 'agoda'));
});

test('plannedRealRuns counts only the companies without a reusable report', () => {
  workspace([request('r1', { items: [item('booking', 'Booking.com')] })],
    { [rep('r1')]: header + section('Booking.com', 'booking', 'https://www.booking.com/', 'r1') });
  const competitors = [{ name: 'Booking.com', slug: 'booking' }, { name: 'Agoda' }];
  const base = { benchmarkType: 'Feature Benchmark', feature: 'Homepage', scope: ['Web'], competitors, now: NOW, days: 30 };
  assert.equal(plannedRealRuns(root, base), 1);
  assert.equal(plannedRealRuns(root, { ...base, fresh: true }), 2);
  assert.equal(plannedRealRuns(root, { ...base, benchmarkType: 'Complete Journey' }), 2);
});
