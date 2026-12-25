/**
 * AI Travel Benchmark Dashboard — Server
 * Reads all project data from the existing file structure on every request.
 * Adding a new benchmark automatically reflects in the dashboard on next load.
 * Run: node server.js
 */

import express from 'express';
import { readFileSync, readdirSync, existsSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import {
  listRequests, createRequest, setStage, cancelRequest, listFeatureBenchmarks,
  listCurrentFeatureBenchmarks, getRequest, pipelineLockStatus,
  STAGES, BENCHMARK_TYPES, SCOPE_OPTIONS, markInterruptedRuns,
} from './lib/requestsStore.js';
import { authMiddleware, requireUser, getIdentity, authStatus, displaySnapshot, ownedBy } from './lib/auth.js';
// Sprint V1.5: startBenchmark now comes from the Dashboard's own Benchmark
// Service (Dashboard -> Benchmark Service -> Agent Provider -> Claude
// Provider), not the Engine. 11_Benchmark_Engine/orchestrator/index.js's
// startBenchmark() stub is intentionally left untouched and unused — the
// Engine itself is not modified by this sprint.
import { startBenchmark, getRunStatus } from './lib/benchmarkService.js';
import { findReusableReport, applyReuse, clearCompanySection, plannedRealRuns, reuseWindowDays } from './lib/reportReuse.js';
import { checkRunAllowed, usageFor } from './lib/runLimits.js';
import { getComparison, ComparisonUnavailable } from './lib/comparisonService.js';
import { BenchmarkScheduler } from '../11_Benchmark_Engine/scheduler/BenchmarkScheduler.js';
import { EVENTS } from '../11_Benchmark_Engine/scheduler/progressEvents.js';
import { logInfo, logError } from '../shared/logger.mjs';
import {
  getStorage, restoreRuntimeStateOnStartup,
  keyForMarkdownRequestPath, resolveEvidenceLocalPath,
} from './lib/storage/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT = join(__dirname, '..');   // AI_Travel_Benchmark_2026/ folder
const PORT = process.env.PORT || 3000;

// ─── Process-level diagnostics (instrumentation only) ───────────────────────
// Registered as early as possible, before the Express app is built, so
// nothing that happens later in this file's setup can occur unobserved.
// Both handlers log with the full stack, then exit — preserving Node's
// existing default behavior (crash on an uncaught exception / unhandled
// rejection). Registering a handler at all suppresses that default unless
// it's restored explicitly, so simply logging here without exiting would
// be a real behavior change, not just instrumentation.
process.on('uncaughtException', (err) => {
  logError('uncaughtException', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  logError('unhandledRejection', reason instanceof Error ? reason : new Error(String(reason)));
  process.exit(1);
});
process.on('SIGTERM', () => {
  logInfo('Received SIGTERM');
});
process.on('SIGINT', () => {
  logInfo('Received SIGINT');
});
process.on('beforeExit', (code) => {
  logInfo('beforeExit', { code });
});
process.on('exit', (code) => {
  logInfo('exit', { code });
});

// ─── Homepage Benchmark Beta: airlines the "Select airlines" step offers ────
// Dashboard-layer data only — the engine (Discovery/Vision/Reports/Scheduler/
// Anti-Bot) is untouched; this just tells the UI what it's allowed to queue.
const HOMEPAGE_BENCHMARK_AIRLINES = [
  { slug: 'emirates', name: 'Emirates', url: 'https://www.emirates.com/' },
  { slug: 'qatar_airways', name: 'Qatar Airways', url: 'https://www.qatarairways.com/' },
  { slug: 'etihad_airways', name: 'Etihad Airways', url: 'https://www.etihad.com/en-ae/' },
  { slug: 'turkish_airlines', name: 'Turkish Airlines', url: 'https://www.turkishairlines.com/en-int/' },
  { slug: 'singapore_airlines', name: 'Singapore Airlines', url: 'https://www.singaporeair.com/' },
  { slug: 'lufthansa', name: 'Lufthansa', url: 'https://www.lufthansa.com/' },
  { slug: 'air_france', name: 'Air France', url: 'https://wwws.airfrance.us/' },
  { slug: 'klm', name: 'KLM', url: 'https://www.klm.com/' },
  { slug: 'delta_air_lines', name: 'Delta Air Lines', url: 'https://www.delta.com/' },
  { slug: 'united_airlines', name: 'United Airlines', url: 'https://www.united.com/' },
  { slug: 'alaska_airlines', name: 'Alaska Airlines', url: 'https://www.alaskaair.com/' },
  { slug: 'airasia', name: 'AirAsia', url: 'https://www.airasia.com/' },
];
const HOMEPAGE_BENCHMARK_CONCURRENCY = 3; // fixed default — not a user-facing choice, per "everything else stays behind the scenes"

// In-memory only: the most recent (or currently running) parallel Homepage
// Benchmark batch. No persistence needed for the Beta — a server restart
// mid-run simply loses live progress; every job that already finished has
// already saved its own report.json/report.md to disk regardless.
let activeHomepageRun = null;

const app = express();
app.use(express.json());
app.use(authMiddleware());   // wires the Clerk session context (no-op without keys)

// ─── Static files ──────────────────────────────────────────────────────────
// Public assets only. Per-user benchmark evidence never comes through here —
// the `/screenshots` mount serves committed research imagery, so the two
// private subtrees (Feature Benchmark evidence cache + navigation runs) are
// forced through the auth+ownership-gated /api/evidence endpoints instead.
app.use(express.static(join(__dirname, 'public')));
app.use('/screenshots', (req, res, next) => {
  if (/(^|\/)_evidence_cache(\/|$)|(^|\/)_navigation_runs(\/|$)/.test(req.path)) {
    return res.status(404).json({ error: 'Not found' });
  }
  next();
}, express.static(join(PROJECT, '03_Screenshots')));

// ─── Public config — drives the sign-in screen, carries no secret ──────────
app.get('/api/config', (req, res) => {
  res.json({ auth: authStatus() });
});

// ─── Auth boundary — every /api route below requires a signed-in identity ──
// A consistent 401 with no hint about what exists. Ownership (which user may
// see which benchmark) is enforced per-route further down.
app.use('/api', requireUser);

// Owner-or-404: look up a request by id and confirm the caller owns it.
// Returns the raw request record, or sends a 404 and returns null. The 404 is
// identical whether the request is missing or simply belongs to someone else,
// so it never leaks another user's request ids.
function ownedRequestOr404(req, res, requestId) {
  const record = getRequest(PROJECT, requestId);
  if (!ownedBy(record, req.identity.userId)) {
    res.status(404).json({ error: 'Not found' });
    return null;
  }
  return record;
}

// Local (non-R2) evidence fallback: the Navigation Runner writes per-step
// screenshots to 03_Screenshots/<slug>/_navigation_runs/<runId>/ keyed by the
// company slug + runId, not by requestId. When STORAGE_PROVIDER=local these
// never reach R2 or the _evidence_cache, so the evidence endpoints look here
// too — newest run wins. Read-only; slug comes from the owned request record.
function localNavRunShots(slug) {
  if (!slug || !/^[a-z0-9_-]+$/i.test(slug)) return [];
  const base = join(PROJECT, '03_Screenshots', slug, '_navigation_runs');
  if (!existsSync(base)) return [];
  const runs = readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()          // runId is an ISO timestamp — lexical sort is chronological
    .reverse();
  for (const run of runs) {
    const dir = join(base, run);
    let files;
    try { files = readdirSync(dir); } catch { continue; }
    const pngs = files.filter((f) => /^[A-Za-z0-9._-]+\.(png|jpe?g|webp)$/i.test(f)).sort();
    if (pngs.length) return pngs.map((f) => ({ filename: f, absPath: join(dir, f) }));
  }
  return [];
}

// ─── Helpers ───────────────────────────────────────────────────────────────
function readJSON(relPath) {
  const full = join(PROJECT, relPath);
  if (!existsSync(full)) return null;
  try { return JSON.parse(readFileSync(full, 'utf8')); } catch { return null; }
}

function readMD(relPath) {
  const full = join(PROJECT, relPath);
  if (!existsSync(full)) return null;
  try { return readFileSync(full, 'utf8'); } catch { return null; }
}

function getMatrix() {
  return readJSON('Master_Benchmark_Matrix.json');
}

function getCompanyFolder(matrix, slug) {
  const co = matrix?.companies?.[slug];
  if (!co?.meta?.report_path) return null;
  const parts = co.meta.report_path.split('/');
  parts.pop();
  return parts.join('/');
}

function listDir(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true });
}

// ─── API: Matrix ────────────────────────────────────────────────────────────
app.get('/api/matrix', (req, res) => {
  const data = getMatrix();
  if (!data) return res.status(500).json({ error: 'Matrix not found' });
  res.json(data);
});

// ─── API: All benchmarks (overview cards) ───────────────────────────────────
app.get('/api/benchmarks', (req, res) => {
  const matrix = getMatrix();
  if (!matrix) return res.status(500).json({ error: 'Matrix not found' });

  const result = matrix.benchmark_plan.map(plan => {
    const co = matrix.companies[plan.slug];
    const folder = getCompanyFolder(matrix, plan.slug);
    const meta = folder ? readJSON(`${folder}/metadata.json`) : null;

    return {
      slug: plan.slug,
      name: plan.name,
      category: plan.category,
      status: plan.status,
      date: plan.date,
      overall_score: plan.overall_score,
      ai_maturity: co?.overview?.ai_maturity || null,
      business_model: co?.overview?.business_model || null,
      has_loyalty: co?.overview?.has_loyalty || false,
      native_booking: co?.overview?.native_booking || false,
      innovation_scores: co?.innovation_scores || null,
      standout_feature: meta?.standout_feature || null,
      patterns_extracted: meta?.patterns_extracted || 0,
      screenshots_count: meta?.screenshots_count || 0,
    };
  });

  res.json(result);
});

// ─── API: Single company ────────────────────────────────────────────────────
app.get('/api/company/:slug', (req, res) => {
  const { slug } = req.params;
  const matrix = getMatrix();
  if (!matrix) return res.status(500).json({ error: 'Matrix not found' });

  const co = matrix.companies[slug];
  if (!co) return res.status(404).json({ error: `Company "${slug}" not found` });

  const plan = matrix.benchmark_plan.find(p => p.slug === slug);
  const folder = getCompanyFolder(matrix, slug);
  const meta = folder ? readJSON(`${folder}/metadata.json`) : null;

  // List journey step files
  const journeyDir = folder ? join(PROJECT, folder, '02_user_journey') : null;
  const journeyFiles = journeyDir && existsSync(journeyDir)
    ? readdirSync(journeyDir).filter(f => f.endsWith('.md')).sort()
    : [];

  res.json({
    slug,
    plan,
    company_data: co,
    meta,
    folder,
    journey_files: journeyFiles,
    has_ux_analysis: folder ? existsSync(join(PROJECT, folder, '03_ux_analysis.md')) : false,
    has_emerging_patterns: folder ? existsSync(join(PROJECT, folder, '04_emerging_patterns.md')) : false,
    has_opportunities: folder ? existsSync(join(PROJECT, folder, '05_innovation_opportunities.md')) : false,
    saudia_brief_path: `07_Saudia_Opportunities/${plan?.name}_opportunities.md`,
    has_saudia_brief: existsSync(join(PROJECT, `07_Saudia_Opportunities/${plan?.name}_opportunities.md`)),
    has_figma: folder ? existsSync(join(PROJECT, `08_Figma/${plan?.name}/annotations.json`)) : false,
  });
});

// ─── API: Markdown content ──────────────────────────────────────────────────
app.get('/api/markdown', async (req, res) => {
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: 'path required' });

  // Security: only allow paths inside the project
  const full = join(PROJECT, filePath);
  if (!full.startsWith(PROJECT)) return res.status(403).json({ error: 'Access denied' });

  // Ownership: a Feature Benchmark report file is per-user benchmark content.
  // `<feature>/<requestId>.md` — the caller must own that request. Any other
  // markdown (committed research: exec summaries, UX analyses) stays readable
  // to any signed-in user. A non-owned or missing report is a plain 404.
  const reportKey = keyForMarkdownRequestPath(String(filePath));
  if (reportKey) {
    const requestId = String(filePath).replace(/\\/g, '/').split('/').pop().replace(/\.md$/, '');
    if (!ownedRequestOr404(req, res, requestId)) return;
  }

  const local = readMD(filePath);
  if (local !== null) return res.json({ content: local, path: filePath });

  // Not on the (ephemeral) local disk. If this is a Feature Benchmark report
  // and persistent storage is enabled, restore it from R2 and serve it
  // through THIS endpoint — the bucket stays private. keyForMarkdownRequestPath
  // returns null for anything that isn't a _Feature_Benchmarks/*.md path, so
  // this never becomes a generic object reader.
  const key = keyForMarkdownRequestPath(String(filePath));
  const storage = getStorage();
  if (key && storage.isRemote) {
    try {
      const restored = await storage.restoreFile(key, full);
      if (restored) {
        logInfo('served report from R2 after local miss', { key });
        return res.json({ content: readMD(filePath), path: filePath, source: 'r2' });
      }
    } catch (err) {
      logError('report R2 restore failed', { key, error: err.message });
    }
  }
  return res.status(404).json({ error: 'File not found' });
});

// ─── API: Feature Benchmark evidence — discovery ───────────────────────────
// Returns ONLY the evidence that belongs to this requestId. Scoped to the
// `screenshots/<requestId>/` object prefix (or the local evidence cache) —
// never an arbitrary bucket listing. requestId is validated.
app.get('/api/evidence/:requestId', async (req, res) => {
  const { requestId } = req.params;
  if (!/^[A-Za-z0-9._-]+$/.test(requestId)) {
    return res.status(400).json({ error: 'invalid request id' });
  }
  const ownedRec = ownedRequestOr404(req, res, requestId);
  if (!ownedRec) return;

  const prefix = `screenshots/${requestId}/`;
  const names = new Set();

  // 1 — persistent store (R2): the source of truth for a completed run, and
  //     what keeps evidence visible after a Render restart.
  const storage = getStorage();
  if (storage.isRemote) {
    try {
      for (const key of await storage.list(prefix)) {
        const name = key.slice(prefix.length);
        if (name && !name.includes('/')) names.add(name);
      }
    } catch (err) {
      logError('evidence listing failed', { requestId, error: err.message });
    }
  }

  // 2 — anything already pulled into the local evidence cache (covers
  //     local-only dev, and avoids a round-trip once restored).
  const cacheDir = join(PROJECT, '03_Screenshots', '_evidence_cache', requestId);
  if (existsSync(cacheDir)) {
    for (const name of readdirSync(cacheDir)) {
      if (/^[A-Za-z0-9._-]+$/.test(name)) names.add(name);
    }
  }

  // 3 — local Navigation Runner output (STORAGE_PROVIDER=local). Keyed by the
  //     owned request's company slug, newest run.
  if (names.size === 0) {
    const items = ownedRec.items || [];
    for (const item of items) {
      for (const s of localNavRunShots(item.slug)) names.add(items.length > 1 ? `${item.slug}__${s.filename}` : s.filename);
    }
  }

  const isImage = (n) => /\.(png|jpe?g|webp)$/i.test(n);
  const screenshots = [...names].filter(isImage).sort().map((filename) => ({
    filename,
    url: `/api/evidence/${encodeURIComponent(requestId)}/${encodeURIComponent(filename)}`,
    type: 'screenshot',
  }));
  const vision = names.has('vision.json')
    ? { filename: 'vision.json', url: `/api/evidence/${encodeURIComponent(requestId)}/vision.json`, type: 'vision' }
    : null;

  res.json({ requestId, screenshots, vision });
});

// ─── API: Feature Benchmark evidence (screenshot / vision json) ─────────────
// Lazy, on-demand: try the local cache, else restore the one object from R2.
// Never lists the bucket, never accepts a path — only (requestId, filename).
app.get('/api/evidence/:requestId/:filename', async (req, res) => {
  const { requestId, filename } = req.params;
  if (!/^[A-Za-z0-9._-]+$/.test(requestId) || !/^[A-Za-z0-9._-]+$/.test(filename)) {
    return res.status(400).json({ error: 'invalid evidence reference' });
  }
  const ownedRec = ownedRequestOr404(req, res, requestId);
  if (!ownedRec) return;
  try {
    const found = await resolveEvidenceLocalPath({
      requestId, filename,
      cacheDir: join(PROJECT, '03_Screenshots', '_evidence_cache'),
    });
    if (found) return res.sendFile(found.path);
    // local Navigation Runner fallback (STORAGE_PROVIDER=local)
    const [prefix, rest] = filename.includes('__') ? filename.split('__') : [null, filename];
    const owner = prefix ? (ownedRec.items || []).find((i) => i.slug === prefix) : ownedRec.items?.[0];
    const navHit = localNavRunShots(owner?.slug).find((s) => s.filename === rest);
    if (navHit) return res.sendFile(navHit.absPath);
    return res.status(404).json({ error: 'evidence not found' });
  } catch (err) {
    logError('evidence fetch failed', { requestId, filename, error: err.message });
    return res.status(500).json({ error: 'could not load evidence' });
  }
});

// ─── API: Screenshots inventory ─────────────────────────────────────────────
app.get('/api/screenshots/:slug', (req, res) => {
  const { slug } = req.params;
  const matrix = getMatrix();
  if (!matrix) return res.json({});

  const co = matrix.companies[slug];
  if (!co) return res.json({});

  const companyName = co.meta?.name || slug;
  const screenshotsRoot = join(PROJECT, '03_Screenshots', companyName);

  if (!existsSync(screenshotsRoot)) return res.json({});

  const result = {};
  try {
    const stepDirs = listDir(screenshotsRoot)
      .filter(d => d.isDirectory())
      .map(d => d.name)
      .sort();

    for (const step of stepDirs) {
      const stepPath = join(screenshotsRoot, step);
      const files = readdirSync(stepPath)
        .filter(f => f.endsWith('.png') || f.endsWith('.jpg') || f.endsWith('.webp'))
        .sort();
      if (files.length > 0) {
        result[step] = files.map(f => ({
          url: `/screenshots/${companyName}/${step}/${f}`,
          name: f,
          step,
        }));
      }
    }
  } catch (e) {
    console.error('Screenshots error:', e.message);
  }

  res.json(result);
});

// ─── API: Homepage Benchmarks (11_Benchmark_Engine MVP pipeline) ────────────
app.get('/api/homepage-benchmarks', (req, res) => {
  const root = join(PROJECT, '02_Benchmark_Repository', '_Homepage_Benchmarks');
  if (!existsSync(root)) return res.json({ items: [] });

  const items = [];
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;

    const report = readJSON(`02_Benchmark_Repository/_Homepage_Benchmarks/${dir.name}/report.json`);
    if (!report) continue;

    const screenshotFile = report.screenshot_path ? report.screenshot_path.split(/[\\/]/).pop() : null;

    items.push({
      slug: dir.name,
      website_name: report.website_name,
      url: report.url,
      website_type: report.website_type,
      confidence: report.confidence,
      benchmark_timestamp: report.benchmark_timestamp,
      screenshot_url: screenshotFile ? `/screenshots/${screenshotFile}` : null,
      ai_ux_analysis: report.ai_ux_analysis || null,
      ai_ux_analysis_error: report.ai_ux_analysis_error || null,
      report_md_path: `02_Benchmark_Repository/_Homepage_Benchmarks/${dir.name}/report.md`,
    });
  }

  items.sort((a, b) => new Date(b.benchmark_timestamp || 0) - new Date(a.benchmark_timestamp || 0));
  res.json({ items });
});

// ─── API: Homepage Benchmark Beta — select airlines, start, watch progress ──
// "Select Homepage Benchmark -> Select airlines -> Click Start -> View
// results" with nothing manual in between. Wraps the existing, unmodified
// Sprint 13 BenchmarkScheduler directly — no new engine capability, just a
// Dashboard-layer trigger for something that already worked from the CLI.
app.get('/api/homepage-benchmarks/airlines', (req, res) => {
  const items = HOMEPAGE_BENCHMARK_AIRLINES.map((a) => {
    const report = readJSON(`02_Benchmark_Repository/_Homepage_Benchmarks/${a.slug}/report.json`);
    return {
      ...a,
      already_benchmarked: !!report,
      last_benchmarked_at: report?.benchmark_timestamp || null,
    };
  });
  res.json({ items, default_concurrency: HOMEPAGE_BENCHMARK_CONCURRENCY });
});

app.post('/api/homepage-benchmarks/run', (req, res) => {
  const slugs = Array.isArray(req.body?.slugs) ? req.body.slugs : [];
  if (slugs.length === 0) {
    return res.status(400).json({ error: 'Select at least one airline.' });
  }

  const bySlug = new Map(HOMEPAGE_BENCHMARK_AIRLINES.map((a) => [a.slug, a]));
  const unknown = slugs.filter((s) => !bySlug.has(s));
  if (unknown.length > 0) {
    return res.status(400).json({ error: `Unknown airline slug(s): ${unknown.join(', ')}` });
  }

  if (activeHomepageRun && !activeHomepageRun.complete) {
    return res.status(409).json({ error: 'A Homepage Benchmark run is already in progress.', runId: activeHomepageRun.runId });
  }

  const companies = slugs.map((slug) => {
    const a = bySlug.get(slug);
    return { companySlug: a.slug, companyName: a.name, url: a.url };
  });

  const scheduler = new BenchmarkScheduler({ companies, concurrency: HOMEPAGE_BENCHMARK_CONCURRENCY });

  activeHomepageRun = {
    runId: scheduler.runId,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    complete: false,
    concurrency: HOMEPAGE_BENCHMARK_CONCURRENCY,
    jobs: scheduler.getStatusSnapshot(),
  };

  const refreshJobs = () => { activeHomepageRun.jobs = scheduler.getStatusSnapshot(); };
  for (const evt of [EVENTS.QUEUED, EVENTS.STARTED, EVENTS.PROGRESS, EVENTS.RETRY, EVENTS.SUCCEEDED, EVENTS.FAILED]) {
    scheduler.on(evt, refreshJobs);
  }
  scheduler.on(EVENTS.BATCH_COMPLETE, () => {
    refreshJobs();
    activeHomepageRun.complete = true;
    activeHomepageRun.finishedAt = new Date().toISOString();
  });

  // Not awaited — the run continues after this response goes out. The
  // frontend polls GET /run/:runId for live status instead of holding the
  // HTTP request open for what can be several minutes.
  scheduler.run().catch((err) => {
    activeHomepageRun.complete = true;
    activeHomepageRun.finishedAt = new Date().toISOString();
    activeHomepageRun.error = err.message;
  });

  res.status(202).json({ runId: scheduler.runId });
});

// Lets the frontend reattach to an in-flight (or just-finished) run after a
// page reload/navigation without needing to already know its runId.
app.get('/api/homepage-benchmarks/run/current', (req, res) => {
  res.json(activeHomepageRun || { runId: null });
});

app.get('/api/homepage-benchmarks/run/:runId', (req, res) => {
  if (!activeHomepageRun || activeHomepageRun.runId !== req.params.runId) {
    return res.status(404).json({ error: 'No such run (or it predates this server session).' });
  }
  res.json(activeHomepageRun);
});

// ─── API: Patterns ──────────────────────────────────────────────────────────
app.get('/api/patterns', (req, res) => {
  const matrix = getMatrix();
  if (!matrix) return res.json({});

  const patternLib = readJSON('06_AI_Trends/pattern_library.json');
  const tracker = matrix.pattern_tracker || {};

  const nameMap = {};
  (matrix.benchmark_plan || []).forEach(p => { nameMap[p.slug] = p.name; });

  const patterns = Object.entries(tracker).map(([id, pat]) => ({
    id,
    ...pat,
    company_names: (pat.companies || []).map(s => nameMap[s] || s),
  }));

  res.json({ patterns, pattern_lib: patternLib });
});

// ─── API: Saudia opportunities ───────────────────────────────────────────────
app.get('/api/saudia', (req, res) => {
  const matrix = getMatrix();
  if (!matrix) return res.json({});

  const nameMap = {};
  (matrix.benchmark_plan || []).forEach(p => { nameMap[p.slug] = p.name; });

  // Gap analysis from matrix
  const gap = matrix.saudia_gap || {};

  // Collect all Saudia opportunity files
  const opportunitiesDir = join(PROJECT, '07_Saudia_Opportunities');
  const briefs = [];
  if (existsSync(opportunitiesDir)) {
    const files = readdirSync(opportunitiesDir).filter(f => f.endsWith('.md'));
    for (const file of files) {
      const content = readMD(`07_Saudia_Opportunities/${file}`);
      if (content) briefs.push({ file, content });
    }
  }

  res.json({ gap, briefs, key_insights: matrix.key_insights || [] });
});

// ─── API: Stats ──────────────────────────────────────────────────────────────
app.get('/api/stats', (req, res) => {
  const matrix = getMatrix();
  if (!matrix) return res.json({});

  const complete = (matrix.benchmark_plan || []).filter(p => p.status === 'complete');
  const planned = (matrix.benchmark_plan || []).length;
  const patterns = Object.keys(matrix.pattern_tracker || {}).length;
  const tableStakes = Object.values(matrix.pattern_tracker || {})
    .filter(p => p.count >= (p.table_stakes_at || 5)).length;
  const gapItems = Object.keys(matrix.saudia_gap || {}).length;

  const avgScore = complete.length > 0
    ? (complete.reduce((s, b) => s + (b.overall_score || 0), 0) / complete.length).toFixed(2)
    : 0;

  res.json({
    benchmarks_complete: complete.length,
    benchmarks_planned: planned,
    patterns_discovered: patterns,
    table_stakes_count: tableStakes,
    saudia_opportunities: gapItems,
    average_score: parseFloat(avgScore),
    scores_range: complete.length > 0
      ? { min: Math.min(...complete.map(b => b.overall_score || 0)), max: Math.max(...complete.map(b => b.overall_score || 0)) }
      : null,
  });
});

// ─── API: Benchmark Requests (Wizard + Queue) ───────────────────────────────
app.get('/api/requests', (req, res) => {
  const uid = req.identity.userId;
  res.json({
    requests: listRequests(PROJECT).filter(r => ownedBy(r, uid)),
    stages: STAGES,
    benchmark_types: BENCHMARK_TYPES,
    scope_options: SCOPE_OPTIONS,
  });
});

app.post('/api/requests', async (req, res) => {
  const { benchmark_type, feature, scope, notes, competitors } = req.body || {};

  if (!benchmark_type || !BENCHMARK_TYPES.includes(benchmark_type)) {
    return res.status(400).json({ error: `benchmark_type must be one of: ${BENCHMARK_TYPES.join(', ')}` });
  }
  if (!feature || !String(feature).trim()) {
    return res.status(400).json({ error: 'feature is required' });
  }
  if (!Array.isArray(competitors) || competitors.length === 0) {
    return res.status(400).json({ error: 'At least one competitor is required' });
  }

  // Monthly run limit: refuse up front a request that could not run at all,
  // instead of creating it and leaving its items stuck in "queued". Companies
  // that will be served from a recent report cost nothing and are not counted.
  const needed = plannedRealRuns(PROJECT, {
    benchmarkType: benchmark_type, feature: String(feature).trim(),
    scope: Array.isArray(scope) ? scope : [], competitors, fresh: req.body?.fresh === true,
  });
  const allowed = checkRunAllowed(PROJECT, req.identity.userId, needed);
  if (!allowed.ok) return res.status(429).json({ error: allowed.error, usage: allowed.usage });

  try {
    // Ownership is assigned from the authenticated session — the browser
    // payload can never choose `created_by` (any created_by/created_by_* in
    // req.body is ignored: it is not read here).
    const snapshot = await displaySnapshot(req.identity);
    const request = createRequest(PROJECT, {
      benchmark_type,
      feature: String(feature).trim(),
      scope: Array.isArray(scope) ? scope : [],
      notes: notes || '',
      competitors,
      ...snapshot,
    });
    res.status(201).json(request);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// requestId:slug pairs whose reuse copy is in flight — a second click during
// the (short) async copy must not start a run or a second copy.
const reuseInFlight = new Set();

app.patch('/api/requests/:id/items/:slug', async (req, res) => {
  const owned = ownedRequestOr404(req, res, req.params.id);
  if (!owned) return;
  const flightKey = `${req.params.id}:${req.params.slug}`;
  if (reuseInFlight.has(flightKey)) {
    return res.status(409).json({ error: 'This benchmark is already being prepared. Wait a moment, then refresh.' });
  }
  try {
    const stage = req.body?.stage;

    // Duplicate-run protection: a "start"/"retry" (stage: 'preparing') is
    // rejected while a pipeline for this requestId is already running. After a
    // terminal state the lock is gone, so an explicit retry proceeds. A
    // crashed run's lock self-expires (see requestsStore).
    if (stage === 'preparing') {
      const lk = pipelineLockStatus(PROJECT, req.params.id, req.params.slug);
      if (lk.locked) {
        return res.status(409).json({
          error: 'A benchmark run for this request is already in progress. Wait for it to finish or fail, then retry.',
          running_since: lk.since,
        });
      }
    }

    // "Capture manually" sends capture_mode: 'assisted'. Anything else is auto.
    const captureMode = stage === 'preparing'
      ? (req.body?.capture_mode === 'assisted' ? 'assisted' : 'auto')
      : undefined;
    const fresh = req.body?.fresh === true;
    const ownedItem = (owned.items || []).find(i => i.slug === req.params.slug);

    // ── Reuse a recent report instead of paying for a new AI run. Only for an
    //    automatic Feature Benchmark start; "Capture manually" and an explicit
    //    fresh run always run the pipeline. If the copy fails for any reason
    //    the code falls through to a normal run — reuse never loses a result.
    if (stage === 'preparing' && !fresh && captureMode === 'auto'
        && owned.benchmark_type === 'Feature Benchmark' && ownedItem) {
      const source = findReusableReport(PROJECT, {
        feature: owned.feature, scope: owned.scope, slug: ownedItem.slug,
        url: ownedItem.url, excludeRequestId: owned.id,
      });
      if (source) {
        reuseInFlight.add(flightKey);
        try {
          await applyReuse(PROJECT, { request: owned, item: ownedItem, source });
          const now = new Date().toISOString();
          const date = String(source.completedAt).slice(0, 10);
          const request = setStage(PROJECT, owned.id, ownedItem.slug, 'completed', {
            started_at: now,
            completed_at: now,
            execution_status: 'success',
            execution_message: `Reused the report from ${date} — no new AI run, no cost. Start a fresh run to capture the site again.`,
            user_facing_message: true,
            capture_mode: captureMode,
            reused_from: { request_id: source.requestId, completed_at: source.completedAt },
          });
          return res.json({ ...request, reused: true });
        } catch (err) {
          logError('report reuse failed — running the pipeline instead', { requestId: owned.id, slug: ownedItem.slug, error: err.message });
        } finally {
          reuseInFlight.delete(flightKey);
        }
      }
    }

    // ── Monthly per-user limit on REAL runs (first runs and retries).
    if (stage === 'preparing') {
      const allowed = checkRunAllowed(PROJECT, req.identity.userId, 1);
      if (!allowed.ok) return res.status(429).json({ error: allowed.error, usage: allowed.usage });
    }

    const meta = captureMode ? { capture_mode: captureMode } : {};
    if (stage === 'preparing') {
      meta.record_run = true;      // counted by the monthly limit
      meta.reused_from = null;     // a real run replaces any reused section
    }
    const request = setStage(PROJECT, req.params.id, req.params.slug, stage, meta);

    // A fresh run of an item that had a reused section: drop that section so
    // the report writer does not end up with two sections for one company.
    if (stage === 'preparing' && ownedItem?.reused_from) {
      await clearCompanySection(PROJECT, { request: owned, slug: ownedItem.slug })
        .catch(err => logError('could not clear reused section before fresh run', { requestId: owned.id, error: err.message }));
    }
    res.json(request);

    // "Run Benchmark" sends stage: 'preparing' — hand off to the Benchmark
    // Service without making the API response wait on it. The item's
    // trigger_prompt already exists (built once at request-creation time by
    // requestsStore.js's unchanged buildTriggerPrompt()) — this is the exact
    // text a human used to copy and paste by hand.
    if (stage === 'preparing') {
      const item = request.items.find(i => i.slug === req.params.slug);
      startBenchmark({
        company: item?.name,
        feature: request.feature,
        scope: request.scope || [],
        benchmarkType: request.benchmark_type,
        requestId: request.id,
        slug: req.params.slug,
        prompt: item?.trigger_prompt,
        projectRoot: PROJECT,
        url: item?.url,
        captureMode,
      });
    }
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ─── API: rank the sites of a comparison against each other ────────────────
// POST because the first call for a report costs one model request; the answer
// is then served from the saved copy.
app.post('/api/requests/:id/comparison', async (req, res) => {
  const owned = ownedRequestOr404(req, res, req.params.id);
  if (!owned) return;
  try {
    res.json(await getComparison(PROJECT, owned));
  } catch (err) {
    if (err instanceof ComparisonUnavailable) return res.status(409).json({ error: err.message });
    logError('comparison failed', { requestId: owned.id, error: err.message });
    res.status(502).json({ error: 'The sites could not be ranked just now. The reports below are unaffected.' });
  }
});

// ─── API: this month's run usage + reuse window (drives the wizard notice) ─
app.get('/api/usage', (req, res) => {
  res.json({ ...usageFor(PROJECT, req.identity.userId), reuse_days: reuseWindowDays() });
});

// ─── API: the signed-in identity (drives "Welcome back, …") ────────────────
app.get('/api/me', (req, res) => {
  const { userId, name, email } = req.identity;
  res.json({ userId, name: name || null, email: email || null });
});

app.get('/api/feature-benchmarks', (req, res) => {
  const uid = req.identity.userId;
  // Only the caller's own Feature Benchmark reports. A report whose request is
  // missing or owned by null (legacy) is never surfaced here.
  res.json({ items: listFeatureBenchmarks(PROJECT).filter(it => ownedBy(it.request, uid)) });
});

// ─── API: Current Feature Benchmarks — the customer-facing product's ONLY ───
// data source for Home and Benchmarks. Legacy research, Homepage Benchmark
// experiments, Complete Journey runs and pipeline verification artifacts are
// filtered out at the model level by listCurrentFeatureBenchmarks(); they
// remain available through the legacy endpoints above for the Archive view.
app.get('/api/current-benchmarks', (req, res) => {
  const uid = req.identity.userId;
  res.json({ items: listCurrentFeatureBenchmarks(PROJECT).filter(b => ownedBy(b, uid)) });
});

app.post('/api/requests/:id/cancel', (req, res) => {
  if (!ownedRequestOr404(req, res, req.params.id)) return;
  try {
    const request = cancelRequest(PROJECT, req.params.id);
    res.json(request);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ─── API: Global Search ──────────────────────────────────────────────────────
app.get('/api/search', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  if (q.length < 2) return res.json({ query: q, results: [] });

  const matrix = getMatrix();
  if (!matrix) return res.json({ query: q, results: [] });

  const results = [];

  function snippet(text, term) {
    const idx = text.toLowerCase().indexOf(term);
    if (idx === -1) return text.replace(/\s+/g, ' ').slice(0, 140).trim();
    const start = Math.max(0, idx - 50);
    const clean = text.replace(/\s+/g, ' ');
    return (start > 0 ? '…' : '') + clean.slice(start, idx + term.length + 70).trim() + '…';
  }

  for (const [slug, co] of Object.entries(matrix.companies || {})) {
    const name = co.meta?.name || slug;

    const overviewHay = [name, co.overview?.business_model, co.overview?.funding_scale, co.overview?.category]
      .filter(Boolean).join(' ').toLowerCase();
    if (overviewHay.includes(q)) {
      results.push({
        type: 'company', label: name,
        snippet: co.overview?.ai_maturity ? `AI Maturity: ${co.overview.ai_maturity} · ${co.overview.business_model || ''}` : '',
        link: `#company/${slug}`,
      });
    }

    for (const [capId, cap] of Object.entries(co.ai_capabilities || {})) {
      const hay = `${capId.replace(/_/g, ' ')} ${cap.label || ''} ${cap.notes || ''}`.toLowerCase();
      if (hay.includes(q)) {
        results.push({
          type: 'ai_capability', label: `${name} — ${capId.replace(/_/g, ' ')}`,
          snippet: cap.notes || cap.label || '', link: `#company/${slug}/overview`,
        });
      }
    }

    for (const [patId, pat] of Object.entries(co.ux_patterns || {})) {
      const hay = `${patId.replace(/_/g, ' ')} ${pat.label || ''} ${pat.notes || ''}`.toLowerCase();
      if (hay.includes(q)) {
        results.push({
          type: 'ux_pattern', label: `${name} — ${patId.replace(/_/g, ' ')}`,
          snippet: pat.notes || pat.label || '', link: `#company/${slug}/overview`,
        });
      }
    }
  }

  const nameMap = {};
  (matrix.benchmark_plan || []).forEach(p => { nameMap[p.slug] = p.name; });

  for (const [id, pat] of Object.entries(matrix.pattern_tracker || {})) {
    const companies = (pat.companies || []).map(s => nameMap[s] || s).join(', ');
    const hay = `${id.replace(/_/g, ' ')} ${pat.label || ''} ${companies}`.toLowerCase();
    if (hay.includes(q)) {
      results.push({
        type: 'pattern', label: pat.label || id.replace(/_/g, ' '),
        snippet: `Seen in ${pat.count || 0} companies${companies ? ': ' + companies : ''}`,
        link: '#trends',
      });
    }
  }

  const seenFeatures = new Set();
  for (const request of listRequests(PROJECT).filter(r => ownedBy(r, req.identity.userId))) {
    const feature = request.feature || '';
    if (!feature || seenFeatures.has(feature.toLowerCase())) continue;
    if (feature.toLowerCase().includes(q)) {
      seenFeatures.add(feature.toLowerCase());
      results.push({
        type: 'feature', label: feature,
        snippet: `${request.benchmark_type} · ${request.items.length} compan${request.items.length === 1 ? 'y' : 'ies'}`,
        link: `#benchmarks?feature=${encodeURIComponent(feature)}`,
      });
    }
  }

  const DOCS = [
    { file: '01_executive_summary.md', label: 'Executive Summary', tab: 'overview' },
    { file: '03_ux_analysis.md', label: 'UX Analysis', tab: 'ux_analysis' },
    { file: '04_emerging_patterns.md', label: 'Emerging Patterns', tab: 'ux_analysis' },
    { file: '05_innovation_opportunities.md', label: 'Innovation Opportunities', tab: 'opportunities' },
  ];

  for (const plan of matrix.benchmark_plan || []) {
    const folder = getCompanyFolder(matrix, plan.slug);
    if (!folder) continue;
    for (const doc of DOCS) {
      const content = readMD(`${folder}/${doc.file}`);
      if (content && content.toLowerCase().includes(q)) {
        results.push({
          type: 'document', label: `${plan.name} — ${doc.label}`,
          snippet: snippet(content, q), link: `#company/${plan.slug}/${doc.tab}`,
        });
      }
    }
  }

  res.json({ query: q, results: results.slice(0, 40) });
});

// ─── Catch-all: return index.html for SPA ───────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(join(__dirname, 'public', 'index.html'));
});

// ─── Startup: restore persistent runtime state BEFORE accepting requests ────
async function start() {
  let providerLabel = 'local';
  try {
    providerLabel = getStorage().provider;
  } catch (err) {
    // STORAGE_PROVIDER=r2 with missing/invalid config. Loud, but the server
    // still boots so the UI and read paths keep working on the local disk;
    // every write that would have persisted logs a clear error.
    logError('storage provider is misconfigured — running without persistence', { error: err.message });
  }

  try {
    const summary = await restoreRuntimeStateOnStartup(PROJECT);
    logInfo('storage startup restore complete', summary);
  } catch (err) {
    logError('storage startup restore failed', { error: err.message });
  }

  // Runs live only in the process that started them: anything still mid-run
  // in the restored state belonged to a process that is gone.
  try {
    const interrupted = markInterruptedRuns(PROJECT, { isActive: (rid, slug) => getRunStatus(rid, slug) === 'running' });
    if (interrupted.length) logInfo('interrupted runs marked failed at startup', { count: interrupted.length, items: interrupted });
  } catch (err) {
    logError('marking interrupted runs failed', { error: err.message });
  }

  const auth = authStatus();
  app.listen(PORT, () => {
    console.log(`\n✅ Benchmark Intelligence`);
    console.log(`   http://localhost:${PORT}\n`);
    console.log(`   Reads live from: ${PROJECT}`);
    console.log(`   Storage provider: ${providerLabel}`);
    console.log(`   Auth: ${auth.configured ? 'Clerk (configured)' : auth.devMode ? 'DEV identity (AUTH_DEV_USER) — local only' : 'NOT configured — set CLERK_PUBLISHABLE_KEY / CLERK_SECRET_KEY'}`);
  });
}

// Export the app for tests; only start a listener when run directly.
export { app };
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  start();
}
