/**
 * The cross-site ranking costs one model call per report: it must be asked
 * once, ignore sites that were not captured, and never keep a broken answer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { getComparison, ComparisonUnavailable, COMPARISON_AREAS } from '../../lib/comparisonService.js';
import { reportRelPath } from '../../lib/reportReuse.js';

const section = (name, slug, found = 'Yes') =>
  `## ${name}\n\n<!-- benchmark-target: company=${name} | slug=${slug} | request=r -->\n\n**Feature found:** ${found}\n\n## What was observed\n\nA page.\n\n---\n\n`;

function setup(id, sections, stage = 'completed') {
  const root = mkdtempSync(join(tmpdir(), 'cmp-'));
  const file = join(root, reportRelPath('Homepage', id));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `# Feature Benchmark\n\n${sections.join('')}`);
  const items = sections.map((s) => ({ name: s.match(/company=(\S+)/)[1], slug: s.match(/slug=(\S+)/)[1], stage }));
  return { root, file, request: { id, feature: 'Homepage', items } };
}

const answer = (names) => ({
  leader: names[0],
  verdict: 'First leads.',
  areas: COMPARISON_AREAS.map((area) => ({ area, ranking: names, tie: false, why: 'Because.' })),
  borrow: [{ from: names[1], what: 'Search box', why: 'Faster.' }, { from: 'Stranger', what: 'x', why: 'y' }],
});

function counting(data) {
  const calls = [];
  return { calls, generate: async (input) => { calls.push(input); return { status: 'completed', data }; } };
}

test('one model call: concurrent and later requests use the saved ranking', async () => {
  const { root, file, request } = setup('r1', [section('Alpha', 'alpha'), section('Beta', 'beta')]);
  const { calls, generate } = counting(answer(['Alpha', 'Beta']));
  const [a, b] = await Promise.all([getComparison(root, request, { generate }), getComparison(root, request, { generate })]);
  const c = await getComparison(root, request, { generate });
  assert.equal(calls.length, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
  assert.equal(c.areas.length, COMPARISON_AREAS.length);
  assert.deepEqual(c.borrow.map((x) => x.from), ['Beta'], 'a site that was not compared is dropped');
  assert.ok(existsSync(file.replace(/\.md$/, '.comparison.json')));
  rmSync(root, { recursive: true, force: true });
});

test('a site whose page was not captured is left out of the ranking', async () => {
  const { root, request } = setup('r2', [section('Alpha', 'alpha'), section('Beta', 'beta'), section('Blocked', 'blocked', 'No')]);
  const { calls, generate } = counting(answer(['Alpha', 'Beta']));
  const out = await getComparison(root, request, { generate });
  assert.deepEqual(out.sites, ['Alpha', 'Beta']);
  assert.deepEqual(calls[0].sites.map((s) => s.name), ['Alpha', 'Beta']);
  rmSync(root, { recursive: true, force: true });
});

test('nothing is asked while a run is still going, or with fewer than two captured sites', async () => {
  const { calls, generate } = counting(answer(['Alpha', 'Beta']));
  const running = setup('r3', [section('Alpha', 'alpha'), section('Beta', 'beta')], 'running');
  await assert.rejects(getComparison(running.root, running.request, { generate }), ComparisonUnavailable);
  const single = setup('r4', [section('Alpha', 'alpha'), section('Beta', 'beta', 'No')]);
  await assert.rejects(getComparison(single.root, single.request, { generate }), ComparisonUnavailable);
  assert.equal(calls.length, 0);
  rmSync(running.root, { recursive: true, force: true });
  rmSync(single.root, { recursive: true, force: true });
});

test('an incomplete answer is not saved, so the next try asks again', async () => {
  const { root, file, request } = setup('r5', [section('Alpha', 'alpha'), section('Beta', 'beta')]);
  const bad = counting(answer(['Alpha']));
  await assert.rejects(getComparison(root, request, { generate: bad.generate }), /incomplete/);
  assert.ok(!existsSync(file.replace(/\.md$/, '.comparison.json')));
  const good = counting(answer(['Alpha', 'Beta']));
  await getComparison(root, request, { generate: good.generate });
  assert.equal(good.calls.length, 1);
  rmSync(root, { recursive: true, force: true });
});
