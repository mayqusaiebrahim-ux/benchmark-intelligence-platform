/**
 * comparisonService — the one step that looks at the sites TOGETHER.
 *
 * Each company is analysed on its own, so its Strong / Moderate / Weak ratings
 * say little about which site does an area better. This makes ONE extra model
 * call per comparison that ranks the sites against each other, and caches the
 * answer next to the report, so reopening the page never pays again.
 */
import { createHash } from 'crypto';
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { extractCompanySection, reportRelPath } from './reportReuse.js';
import { getStorage, keyForReportPath, keyForScreenshot, persistBytes } from './storage/index.js';
import { runComparison } from './providers/ComparisonProvider.js';
import { logError } from '../../shared/logger.mjs';

export const COMPARISON_AREAS = ['Visual hierarchy', 'Primary task', 'Content order', 'Navigation', 'Consistency', 'Trust', 'Readability'];
const FINISHED = new Set(['completed', 'failed', 'runtime_failed', 'reasoning_failed', 'verification_failed']);

const inFlight = new Map();

/** A request that cannot be compared (yet). The message is shown to the user. */
export class ComparisonUnavailable extends Error {}

async function restoreIfMissing(key, path) {
  const storage = getStorage();
  if (existsSync(path) || !storage.isRemote || !key) return;
  await storage.restoreFile(key, path).catch(() => false);
}

/** The company's captured screenshot (PNG bytes), or null. */
async function screenshotFor(projectRoot, requestId, slug) {
  const dir = join(projectRoot, '03_Screenshots', '_evidence_cache', requestId);
  const mine = (n) => n.startsWith(`${slug}__`) && n.endsWith('.png') && !/\.part\d+\.png$/.test(n);
  let name = existsSync(dir) ? readdirSync(dir).filter(mine).sort()[0] : null;
  const storage = getStorage();
  if (!name && storage.isRemote) {
    const prefix = `screenshots/${requestId}/`;
    const keys = await storage.list(prefix).catch(() => []);
    name = keys.map((k) => k.slice(prefix.length)).filter(mine).sort()[0] || null;
    if (name) await restoreIfMissing(keyForScreenshot(requestId, name), join(dir, name));
  }
  const full = name ? join(dir, name) : null;
  return full && existsSync(full) ? readFileSync(full) : null;
}

/** Keeps only what the model is allowed to say: known sites, each area ranked in full. */
export function cleanComparison(data, names) {
  const known = (n) => names.find((x) => x.toLowerCase() === String(n || '').trim().toLowerCase());
  const areas = [];
  for (const area of COMPARISON_AREAS) {
    const row = (data?.areas || []).find((a) => String(a.area).toLowerCase() === area.toLowerCase());
    if (!row) continue;
    const ranking = [...new Set((row.ranking || []).map(known).filter(Boolean))];
    if (ranking.length !== names.length || !String(row.why || '').trim()) continue;
    areas.push({ area, ranking, tie: !!row.tie, why: String(row.why).trim() });
  }
  if (!areas.length) return null;
  const borrow = (data?.borrow || [])
    .map((b) => ({ from: known(b.from), what: String(b.what || '').trim(), why: String(b.why || '').trim() }))
    .filter((b) => b.from && b.what);
  return {
    leader: known(data?.leader) || null,
    verdict: String(data?.verdict || '').trim(),
    areas,
    borrow,
  };
}

async function build(projectRoot, request, generate) {
  const report = join(projectRoot, reportRelPath(request.feature, request.id));
  await restoreIfMissing(keyForReportPath(report), report);
  if (!existsSync(report)) throw new ComparisonUnavailable('The report is not available yet.');
  const markdown = readFileSync(report, 'utf8');

  // A company whose page was not reached (blocked, error page) has nothing to rank.
  const sites = (request.items || [])
    .map((item) => ({ name: item.name, slug: item.slug, report: extractCompanySection(markdown, item.slug) }))
    .filter((s) => s.report && /\*\*Feature found:\*\*\s*Yes/i.test(s.report));
  if (sites.length < 2) throw new ComparisonUnavailable('A comparison needs at least two sites whose page was captured.');

  const hash = createHash('sha1').update(sites.map((s) => s.report).join('\n')).digest('hex');
  const cache = report.replace(/\.md$/, '.comparison.json');
  const cacheKey = keyForReportPath(report).replace(/\.md$/, '.comparison.json');
  await restoreIfMissing(cacheKey, cache);
  if (existsSync(cache)) {
    try {
      const saved = JSON.parse(readFileSync(cache, 'utf8'));
      if (saved.hash === hash) return saved;
    } catch { /* unreadable cache: build it again */ }
  }

  for (const site of sites) site.image = await screenshotFor(projectRoot, request.id, site.slug);
  const result = await generate({ feature: request.feature, areas: COMPARISON_AREAS, sites });
  if (result.status !== 'completed') throw new Error(result.error || 'The comparison could not be generated.');
  const clean = cleanComparison(result.data, sites.map((s) => s.name));
  if (!clean) throw new Error('The comparison came back incomplete. Try again.');

  const saved = { hash, sites: sites.map((s) => s.name), ...clean };
  const bytes = JSON.stringify(saved, null, 2);
  writeFileSync(cache, bytes, 'utf8');
  const res = await persistBytes(cacheKey, Buffer.from(bytes));
  if (!res.ok) logError('comparison: could not be saved to persistent storage', { requestId: request.id, error: res.error });
  return saved;
}

/** The saved ranking for this request, or a new one. Concurrent callers share one model call. */
export function getComparison(projectRoot, request, { generate = runComparison } = {}) {
  if ((request.items || []).some((i) => !FINISHED.has(i.stage))) {
    return Promise.reject(new ComparisonUnavailable('The sites will be ranked once every run has finished.'));
  }
  if (!inFlight.has(request.id)) {
    inFlight.set(request.id, build(projectRoot, request, generate).finally(() => inFlight.delete(request.id)));
  }
  return inFlight.get(request.id);
}
