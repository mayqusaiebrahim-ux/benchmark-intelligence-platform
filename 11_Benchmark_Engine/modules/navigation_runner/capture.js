/**
 * Navigation Runner — evidence capture.
 * The only file that persists anything to disk. Screenshots go to
 * 03_Screenshots/ (matches every other screenshot in this project); HTML
 * snapshots, per-step metadata, and the run manifest go to
 * 02_Benchmark_Repository/_Navigation_Runs/ (matches the existing
 * _Homepage_Benchmarks/ / _Feature_Benchmarks/ convention for pipeline output
 * that isn't yet part of the full 11-deliverable structure).
 */

import { mkdirSync, writeFileSync, copyFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { logInfo, logError } from '../../../shared/logger.mjs';

const RENDER_WAIT_MS = 10000;

/**
 * Wait (bounded) until the page shows real content: some visible text or a
 * visible image. Never throws; returns whether content appeared.
 */
export async function waitForRenderedContent(page, { timeoutMs = RENDER_WAIT_MS } = {}) {
  try {
    await page.waitForFunction(() => {
      const text = (document.body && document.body.innerText || '').trim();
      if (text.length >= 40) return true;
      return Array.from(document.images || []).some((img) => img.complete && img.naturalWidth > 32 && img.getClientRects().length);
    }, null, { timeout: timeoutMs, polling: 500 });
    return true;
  } catch {
    logInfo('Navigation Runner: page still showed no visible content after the bounded wait — capturing anyway', { waitedMs: timeoutMs });
    return false;
  }
}

const BASE_PAGE_WAIT_MS = 20000;
const BASE_PAGE_MIN_CONTROLS = 8;

/**
 * For a base page (homepage): a loading screen with a cookie banner already has
 * text, so also wait until the page offers several visible controls outside
 * cookie / consent / dialog boxes. Bounded and best-effort; never throws.
 */
export async function waitForBasePage(page, { timeoutMs = BASE_PAGE_WAIT_MS } = {}) {
  try {
    await page.waitForFunction((min) => {
      const skip = '[role="dialog"], [aria-modal="true"], dialog, [id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i]';
      const controls = Array.from(document.querySelectorAll('a[href], button, input, select, [role="button"]')).filter((el) => {
        const box = el.getBoundingClientRect();
        const wrapper = el.closest(skip);
        return box.width > 0 && box.height > 0 && (!wrapper || wrapper === document.body || wrapper === document.documentElement);
      });
      return controls.length >= min;
    }, BASE_PAGE_MIN_CONTROLS, { timeout: timeoutMs, polling: 500 });
    return true;
  } catch {
    logInfo('Navigation Runner: base page still looked unfinished after the bounded wait — capturing anyway', { waitedMs: timeoutMs });
    return false;
  }
}

const SCREENSHOT_TIMEOUT_MS = 10000;

/**
 * Take a real viewport screenshot, bounded. page.screenshot() waits for
 * document.fonts.ready inside its timeout; live finding
 * (req_1792589857523_449d1afe, Saudia) — a font load that never settles
 * made it time out after 30s and no screenshot was saved. On a timeout,
 * capture the same viewport with Chromium's own Page.captureScreenshot,
 * which has no font wait. Throws if neither produced an image.
 */
export async function takeViewportScreenshot(page, path, { timeoutMs = SCREENSHOT_TIMEOUT_MS } = {}) {
  try {
    await page.screenshot({ path, fullPage: false, timeout: timeoutMs });
    return { method: 'playwright' };
  } catch (err) {
    if (!/timeout/i.test(err.message) || typeof page.context !== 'function') throw err;
    logInfo('Navigation Runner: page.screenshot timed out (it waits for web fonts) — capturing the viewport via CDP', { error: err.message.split('\n')[0] });
    const cdp = await page.context().newCDPSession(page);
    try {
      let timer;
      const { data } = await Promise.race([
        cdp.send('Page.captureScreenshot', { format: 'png' }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`CDP screenshot timed out after ${timeoutMs}ms`)), timeoutMs); }),
      ]).finally(() => clearTimeout(timer));
      const png = Buffer.from(data || '', 'base64');
      if (!png.length) throw new Error('CDP screenshot returned no image data');
      writeFileSync(path, png);
      return { method: 'cdp', fallbackReason: err.message.split('\n')[0] };
    } finally {
      await cdp.detach().catch(() => {});
    }
  }
}

// Full-page captures are capped: enough for a homepage, bounded in memory and
// still readable once the vision model downscales it.
export const FULL_PAGE_MAX_HEIGHT = 6000;
const POPUP_SETTLE_MS = 2500;
// A tall page is also saved in readable slices (<shot>.part1.png, ...) because
// a vision model shrinks one very tall image until its text is unreadable.
export const SLICE_HEIGHT = 1500;

/**
 * Close promotional / sign-in / newsletter dialogs that cover a base page.
 * Only ever presses Escape or a control that reads as "close" inside a dialog;
 * never a call-to-action. Never throws. Returns how many were closed.
 */
export async function dismissPopups(page, { settleMs = POPUP_SETTLE_MS, rounds = 3 } = {}) {
  let closed = 0;
  try {
    await page.waitForTimeout(settleMs); // such dialogs open a moment after load
    for (let i = 0; i < rounds; i++) {
      const state = await page.evaluate(() => {
        const vis = (el) => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 100 && r.height > 80 && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0;
        };
        const dialog = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]')).find(vis);
        if (!dialog) return 'none';
        const closeRe = /^(close|dismiss|not now|no,? thanks|maybe later|skip|×|✕|✖|x|إغلاق|ليس الآن|لاحقا)|\b(close|dismiss)\b|إغلاق/i;
        const btn = Array.from(dialog.querySelectorAll('button, [role="button"], a[aria-label]')).find((el) => {
          const name = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('title') || '').trim();
          return name && name.length <= 40 && closeRe.test(name) && el.getClientRects().length;
        });
        document.querySelectorAll('[data-bench-popup-close]').forEach((e) => e.removeAttribute('data-bench-popup-close'));
        if (!btn) return 'dialog';
        btn.setAttribute('data-bench-popup-close', '1');
        return 'closable';
      });
      if (state !== 'closable' && state !== 'dialog') break;
      if (state === 'closable') await page.locator('[data-bench-popup-close="1"]').first().click({ timeout: 2500 });
      else await page.keyboard.press('Escape');
      await page.waitForTimeout(600);
      closed++;
    }
  } catch (err) {
    logInfo('Navigation Runner: popup dismissal skipped', { error: String(err.message).split('\n')[0] });
  }
  return closed;
}

/**
 * Screenshot the whole page from the top, up to FULL_PAGE_MAX_HEIGHT. Scrolls
 * through first so lazy-loaded sections render. Falls back to the viewport.
 */
export async function takeFullPageScreenshot(page, path, { timeoutMs = SCREENSHOT_TIMEOUT_MS } = {}) {
  try {
    const size = await page.evaluate(async (max) => {
      const height = () => Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
      for (let y = 0; y < Math.min(height(), max); y += window.innerHeight) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 250));
      }
      window.scrollTo(0, 0);
      await new Promise((r) => setTimeout(r, 400));
      return { width: window.innerWidth, height: Math.min(height(), max) };
    }, FULL_PAGE_MAX_HEIGHT);
    if (size && size.width > 0 && size.height > 0) {
      await page.screenshot({ path, fullPage: true, clip: { x: 0, y: 0, width: size.width, height: size.height }, timeout: timeoutMs * 2 });
      let slices = 0;
      if (size.height > SLICE_HEIGHT) {
        for (let y = 0; y < size.height; y += SLICE_HEIGHT) {
          await page.screenshot({ path: `${path}.part${slices + 1}.png`, fullPage: true, clip: { x: 0, y, width: size.width, height: Math.min(SLICE_HEIGHT, size.height - y) }, timeout: timeoutMs });
          slices++;
        }
      }
      return { method: 'playwright', fullPage: true, slices };
    }
  } catch (err) {
    logInfo('Navigation Runner: full-page capture failed — capturing the viewport', { error: String(err.message).split('\n')[0] });
  }
  return { ...(await takeViewportScreenshot(page, path, { timeoutMs })), fullPage: false };
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..', '..', '..');

function stepFolderName(index, stepId) {
  return `${String(index + 1).padStart(2, '0')}_${stepId}`;
}

/**
 * captureStepEvidence — takes a screenshot, grabs the current HTML, and
 * writes per-step metadata. Runs regardless of whether the step's action
 * succeeded — a failed step's "what we were looking at" is useful evidence
 * too. Never throws: a capture failure is recorded in the metadata rather
 * than aborting the run.
 */
export async function captureStepEvidence(page, { companySlug, runId, index, step, actionResult }) {
  const folderLabel = stepFolderName(index, step.id);

  const screenshotDir = join(PROJECT_ROOT, '03_Screenshots', companySlug, '_navigation_runs', runId);
  const dataDir = join(PROJECT_ROOT, '02_Benchmark_Repository', '_Navigation_Runs', companySlug, runId, folderLabel);
  mkdirSync(screenshotDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const screenshotPath = join(screenshotDir, `${folderLabel}.png`);
  const htmlPath = join(dataDir, 'page.html');
  const metadataPath = join(dataDir, 'metadata.json');

  let screenshotSaved = false;
  let captureError = null;

  // Agent-mode (autonomous_navigator) drives its OWN Browserbase session, so
  // the `page` passed here is not where navigation happened. The autonomous
  // navigator already captured the real evidence from its session and hands
  // it back via actionResult.evidenceOverride — use that verbatim.
  const override = actionResult && actionResult.evidenceOverride;
  if (override && override.screenshotPath && existsSync(override.screenshotPath)) {
    try {
      copyFileSync(override.screenshotPath, screenshotPath);
      screenshotSaved = true;
      logInfo('Navigation Runner: evidence screenshot taken from agent session', { screenshotPath, stepId: step.id });
    } catch (err) {
      logError('Navigation Runner: could not copy agent evidence screenshot', err, { stepId: step.id });
    }
    writeFileSync(htmlPath, override.pageHtml || '', 'utf8');
    const metadata = {
      step_id: step.id, step_title: step.title, step_index: index,
      page_url: override.pageUrl || null,
      action_taken: actionResult.action_taken,
      status: actionResult.success ? 'success' : 'failed',
      error: actionResult.error || null,
      screenshot_path: screenshotSaved ? screenshotPath : null,
      html_snapshot_path: htmlPath,
      captured_at: new Date().toISOString(),
      navigation_mode: 'agent',
    };
    writeFileSync(metadataPath, JSON.stringify(metadata, null, 2) + '\n', 'utf8');
    return {
      page_url: override.pageUrl || null,
      screenshot_path: screenshotSaved ? screenshotPath : null,
      html_snapshot_path: htmlPath,
      metadata_path: metadataPath,
    };
  }

  // No live page and no override (e.g. agent crashed before making a page and
  // no fallback browser) — write honest empty evidence, never throw.
  if (!page) {
    writeFileSync(htmlPath, '', 'utf8');
    writeFileSync(metadataPath, JSON.stringify({
      step_id: step.id, step_title: step.title, step_index: index, page_url: null,
      action_taken: actionResult.action_taken, status: actionResult.success ? 'success' : 'failed',
      error: actionResult.error || null, screenshot_path: null, html_snapshot_path: htmlPath,
      captured_at: new Date().toISOString(), navigation_mode: 'agent (no page)',
    }, null, 2) + '\n', 'utf8');
    return { page_url: null, screenshot_path: null, html_snapshot_path: htmlPath, metadata_path: metadataPath };
  }

  try {
    // A base page (homepage) is captured whole, with covering popups closed.
    // Other steps keep the viewport: there a dialog or panel can BE the feature.
    // CAPTURE_FULL_PAGE=false restores viewport-only on a memory-tight host.
    await waitForRenderedContent(page);
    const basePage = step.id === 'step_01_entry' && !step.goal_driven;
    if (basePage) await waitForBasePage(page);
    const popupsClosed = basePage ? await dismissPopups(page) : 0;
    const shot = basePage && process.env.CAPTURE_FULL_PAGE !== 'false'
      ? await takeFullPageScreenshot(page, screenshotPath)
      : await takeViewportScreenshot(page, screenshotPath);
    screenshotSaved = true;
    logInfo('Navigation Runner: screenshot written', { screenshotPath, stepId: step.id, fullPage: !!shot.fullPage, method: shot.method, popupsClosed });
  } catch (err) {
    // Intentional swallow, unchanged — capture failure shouldn't crash the
    // run (reflected in metadata below). Logged, not rethrown: rethrowing
    // here would change this step's existing resilience behavior.
    captureError = `Screenshot capture failed: ${err.message.split('\n')[0]}`;
    logError('Navigation Runner: screenshot capture failed', err, { screenshotPath, stepId: step.id });
  }

  let html = '';
  try {
    html = await page.content();
  } catch {
    // Leave empty rather than fail the whole step over a snapshot issue.
  }
  writeFileSync(htmlPath, html, 'utf8');

  let pageUrl = null;
  try {
    pageUrl = page.url();
  } catch {
    // Page may already be closed/navigated away in a failure scenario.
  }

  const metadata = {
    step_id: step.id,
    step_title: step.title,
    step_index: index,
    page_url: pageUrl,
    action_taken: actionResult.action_taken,
    // A step with no saved screenshot has no evidence — never "success".
    status: actionResult.success && screenshotSaved ? 'success' : 'failed',
    error: actionResult.error || captureError,
    screenshot_path: screenshotSaved ? screenshotPath : null,
    html_snapshot_path: htmlPath,
    captured_at: new Date().toISOString(),
  };
  writeFileSync(metadataPath, JSON.stringify(metadata, null, 2) + '\n', 'utf8');

  return {
    page_url: pageUrl,
    screenshot_path: screenshotSaved ? screenshotPath : null,
    html_snapshot_path: htmlPath,
    metadata_path: metadataPath,
    capture_error: captureError,
  };
}

/**
 * writeRunManifest — the single summary file for a whole navigation run,
 * written once at the end. Every field here is drawn from data the caller
 * already collected — this function only assembles and persists it.
 */
export function writeRunManifest({ companySlug, runId, journeyPlan, steps, startedAt, finishedAt }) {
  const dir = join(PROJECT_ROOT, '02_Benchmark_Repository', '_Navigation_Runs', companySlug, runId);
  mkdirSync(dir, { recursive: true });
  const manifestPath = join(dir, 'run_manifest.json');

  const manifest = {
    schema_version: '0.1.0',
    run_id: runId,
    company_slug: companySlug,
    starting_url: journeyPlan.starting_url,
    primary_goal: journeyPlan.primary_goal,
    started_at: startedAt,
    finished_at: finishedAt,
    steps,
    summary: {
      total: steps.length,
      succeeded: steps.filter(s => s.status === 'success').length,
      failed: steps.filter(s => s.status === 'failed').length,
      skipped: steps.filter(s => s.status === 'skipped').length,
    },
  };

  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifestPath;
}
