import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractCompanySection, removeCompanySection } from '../../lib/reportReuse.js';

const section = (name, slug) => `## ${name}\n<!-- benchmark-target: company=${name} | slug=${slug} | url=u | feature=Homepage | request=r1 -->\n\n**Feature found:** yes\n\n## What was observed\nhero\n\n## Benchmark assessment\n| Area | Rating |\n\n---\n`;
const report = `# Feature Benchmark\n\n${section('A', 'a')}\n${section('B', 'b')}`;

test('a company section keeps its own sub-headings and stops at the next company', () => {
  const a = extractCompanySection(report, 'a');
  assert.match(a, /## What was observed/);
  assert.match(a, /## Benchmark assessment/);
  assert.doesNotMatch(a, /slug=b/);
});

test('removing a company removes its whole section only', () => {
  const rest = removeCompanySection(report, 'a');
  assert.doesNotMatch(rest, /slug=a /);
  assert.equal((rest.match(/## What was observed/g) || []).length, 1);
});
