/**
 * reportReuse — serve a recent, already-paid-for Feature Benchmark section
 * instead of running the whole AI pipeline again.
 *
 * Every real run costs AI calls (navigation agent, Vision, Reasoning). When a
 * team asks for the same company + feature + scope more than once inside a
 * short window, the earlier report is still a faithful answer, so the new
 * request gets a copy of that company's section (and its evidence) and is
 * marked completed without touching any AI provider.
 *
 * Rules (all must hold for a source to be reusable):
 *   - Feature Benchmark, not cancelled, not a dev/verification artifact;
 *   - same feature (slugified) and same scope set;
 *   - the company item has the same slug, completed successfully, and was an
 *     ORIGINAL run (never a reuse of a reuse — the trail always points at the
 *     run that actually captured the evidence);
 *   - when both sides know the site URL, it is the same host;
 *   - completed within REPORT_REUSE_DAYS (default 30; 0 turns reuse off);
 *   - its report file still exists and carries that company's section.
 *
 * Reuse crosses users on purpose — that is where a team saves money. Only the
 * copied section and evidence are shared, never the other user's request.
 * A user can always force a fresh run (`fresh: true`).
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, copyFileSync } from 'fs';
import { join } from 'path';
import { listRequests, DEV_ARTIFACT_RE } from './requestsStore.js';
import { getStorage, keyForReportPath, keyForScreenshot, persistFile } from './storage/index.js';
import { logInfo, logError } from '../../shared/logger.mjs';

export const DEFAULT_REUSE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

/** Reuse window in days from REPORT_REUSE_DAYS. 0 disables reuse. */
export function reuseWindowDays(env = process.env) {
  const raw = env.REPORT_REUSE_DAYS;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_REUSE_DAYS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_REUSE_DAYS;
}

function slugify(name) {
  return String(name).toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function scopeKey(scope) {
  return [...(scope || [])].map(s => String(s).trim().toLowerCase()).filter(Boolean).sort().join('|');
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function reportRelPath(feature, requestId) {
  return `02_Benchmark_Repository/_Feature_Benchmarks/${slugify(feature)}/${requestId}.md`;
}

/**
 * The `## Company` section of a Feature Benchmark report that belongs to
 * `slug`, identified by the writer's machine-readable target marker.
 * Returns the section text (ending with its `---` rule) or null.
 */
export function extractCompanySection(markdown, slug) {
  const markerRe = new RegExp(`<!--\\s*benchmark-target:[^>]*\\bslug=${escapeRe(slug)}(\\s|\\|)`);
  // Split only at company headings (those followed by the target marker):
  // the analysis inside a company section has its own `## ` headings.
  for (const part of String(markdown || '').split(/^(?=## [^\n]*\r?\n\s*<!--\s*benchmark-target:)/m)) {
    if (part.startsWith('## ') && markerRe.test(part)) return part.trimEnd();
  }
  return null;
}

/** The report text with `slug`'s section removed (other companies kept). */
export function removeCompanySection(markdown, slug) {
  const section = extractCompanySection(markdown, slug);
  if (!section) return markdown;
  const idx = markdown.indexOf(section);
  let end = idx + section.length;
  while (markdown[end] === '\n') end++;
  return markdown.slice(0, idx) + markdown.slice(end);
}

/**
 * Newest reusable source for one company of a would-be request, or null.
 * @returns {null | { requestId, item, section, completedAt }}
 */
export function findReusableReport(projectRoot, { feature, scope, slug, url, excludeRequestId = null, now = Date.now(), days = reuseWindowDays() }) {
  if (!days || days <= 0 || !feature || !slug) return null;
  const cutoff = now - days * DAY_MS;
  const featureSlug = slugify(feature);
  const wantScope = scopeKey(scope);
  const wantHost = url ? hostOf(url) : '';

  let best = null;
  for (const r of listRequests(projectRoot)) {
    if (r.id === excludeRequestId) continue;
    if (r.benchmark_type !== 'Feature Benchmark' || r.cancelled) continue;
    if (DEV_ARTIFACT_RE.test(`${r.feature || ''} ${r.notes || ''}`)) continue;
    if (slugify(r.feature || '') !== featureSlug || scopeKey(r.scope) !== wantScope) continue;

    const item = (r.items || []).find(i => i.slug === slug);
    if (!item || item.stage !== 'completed' || item.reused_from) continue;
    const completedAt = Date.parse(item.completed_at || '');
    if (!Number.isFinite(completedAt) || completedAt < cutoff || completedAt > now + DAY_MS) continue;
    if (wantHost && item.url && hostOf(item.url) !== wantHost) continue;
    if (best && completedAt <= best.completedAtMs) continue;

    const full = join(projectRoot, reportRelPath(r.feature, r.id));
    if (!existsSync(full)) continue;
    const section = extractCompanySection(readFileSync(full, 'utf8'), slug);
    if (!section || !/\*\*Feature found:\*\*/.test(section)) continue;

    best = { requestId: r.id, item, section, completedAt: item.completed_at, completedAtMs: completedAt };
  }
  if (!best) return null;
  const { completedAtMs, ...out } = best;
  return out;
}

/**
 * How many companies of a would-be request need a REAL run (the rest will be
 * served from a recent report). Used to check the monthly limit before the
 * request is even created.
 */
export function plannedRealRuns(projectRoot, { benchmarkType, feature, scope, competitors, fresh = false, now = Date.now(), days = reuseWindowDays() }) {
  const list = Array.isArray(competitors) ? competitors : [];
  if (fresh || benchmarkType !== 'Feature Benchmark') return list.length;
  return list.filter(c => !findReusableReport(projectRoot, {
    feature, scope, slug: c?.slug || slugify(c?.name || ''), url: c?.url || null, now, days,
  })).length;
}

/** Re-target a source section at the new request, with a visible reuse note. */
export function buildReusedSection(section, { newRequestId, sourceRequestId, sourceCompletedAt }) {
  const date = String(sourceCompletedAt || '').slice(0, 10);
  const note = `**Reused report:** copied from the run completed on ${date} (request ${sourceRequestId}). ` +
    'No new AI run was made for this section. Start a fresh run to capture the site again.';
  let out = section.replace(
    /(<!--\s*benchmark-target:[^>]*?)\brequest=[A-Za-z0-9._-]+([^>]*-->)/,
    (_, a, b) => `${a}request=${newRequestId} | reused_from=${sourceRequestId}${b}`,
  );
  // Keep "Benchmarked at" (it is the true capture time); put the note right after it.
  if (/\*\*Benchmarked at:\*\*.*$/m.test(out)) {
    out = out.replace(/(\*\*Benchmarked at:\*\*.*)$/m, `$1\n${note}`);
  } else {
    out = out.replace(/(-->)/, `$1\n\n${note}`);
  }
  return out;
}

async function copyEvidence(projectRoot, sourceRequestId, newRequestId, slug) {
  const cacheRoot = join(projectRoot, '03_Screenshots', '_evidence_cache');
  const srcDir = join(cacheRoot, sourceRequestId);
  const dstDir = join(cacheRoot, newRequestId);
  const storage = getStorage();
  const names = new Set();

  if (storage.isRemote) {
    try {
      const prefix = `screenshots/${sourceRequestId}/`;
      for (const key of await storage.list(prefix)) {
        const name = key.slice(prefix.length);
        if (!name || name.includes('/') || !SAFE_NAME.test(name)) continue;
        const local = join(srcDir, name);
        if (!existsSync(local)) await storage.restoreFile(key, local).catch(() => false);
        if (existsSync(local)) names.add(name);
      }
    } catch (err) {
      logError('report reuse: evidence listing failed', { sourceRequestId, error: err.message });
    }
  }
  if (existsSync(srcDir)) {
    for (const name of readdirSync(srcDir)) if (SAFE_NAME.test(name)) names.add(name);
  }
  if (!names.size) return 0;

  mkdirSync(dstDir, { recursive: true });
  let copied = 0;
  for (const name of names) {
    // `<slug>__file` belongs to one company of a multi-company request.
    if (name.includes('__') && !name.startsWith(`${slug}__`)) continue;
    const from = join(srcDir, name);
    if (!existsSync(from)) continue;
    copyFileSync(from, join(dstDir, name));
    const res = await persistFile(keyForScreenshot(newRequestId, name), from);
    if (!res.ok) logError('report reuse: evidence upload failed', { newRequestId, name, error: res.error });
    copied++;
  }
  return copied;
}

/**
 * Write the reused section into the new request's report (and persistent
 * storage) and copy the evidence. Throws if the report cannot be saved — the
 * caller then falls back to a normal run, so reuse can never lose a result.
 * @returns {Promise<{ reportPath: string, evidenceFiles: number }>}
 */
export async function applyReuse(projectRoot, { request, item, source }) {
  const rel = reportRelPath(request.feature, request.id);
  const full = join(projectRoot, rel);
  const section = buildReusedSection(source.section, {
    newRequestId: request.id,
    sourceRequestId: source.requestId,
    sourceCompletedAt: source.completedAt,
  });

  mkdirSync(join(full, '..'), { recursive: true });
  const header = `# Feature Benchmark — ${request.feature}\n\n`;
  const existing = existsSync(full) ? removeCompanySection(readFileSync(full, 'utf8'), item.slug) : header;
  writeFileSync(full, `${existing}${section}\n\n`, 'utf8');

  if (getStorage().isRemote) {
    const res = await persistFile(keyForReportPath(full), full);
    if (!res.ok) throw new Error(`reused report could not be saved to persistent storage (${res.error})`);
  }

  let evidenceFiles = 0;
  try {
    evidenceFiles = await copyEvidence(projectRoot, source.requestId, request.id, item.slug);
  } catch (err) {
    // Evidence is supporting material; the report itself is already saved.
    logError('report reuse: evidence copy failed', { requestId: request.id, error: err.message });
  }

  logInfo('report reused instead of a new AI run', {
    requestId: request.id, slug: item.slug, sourceRequestId: source.requestId,
    sourceCompletedAt: source.completedAt, evidenceFiles,
  });
  return { reportPath: rel, evidenceFiles };
}

/** Drop `slug`'s section from a request's report before a fresh re-run. */
export async function clearCompanySection(projectRoot, { request, slug }) {
  const full = join(projectRoot, reportRelPath(request.feature, request.id));
  if (!existsSync(full)) return false;
  const before = readFileSync(full, 'utf8');
  const after = removeCompanySection(before, slug);
  if (after === before) return false;
  writeFileSync(full, after, 'utf8');
  if (getStorage().isRemote) await persistFile(keyForReportPath(full), full);
  return true;
}
