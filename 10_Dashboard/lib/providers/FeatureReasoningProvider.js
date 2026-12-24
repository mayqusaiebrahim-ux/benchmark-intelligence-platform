/**
 * FeatureReasoningProvider — Sprint Reset: the Reasoning call for the
 * Feature Benchmark pipeline only. A direct Anthropic Messages API call,
 * same conventions as ClaudeProvider.js (env loading, streaming,
 * output_config.format), but against FEATURE_REPORT_SCHEMA instead of the
 * empirically-too-large REASONING_OUTPUT_SCHEMA. Deliberately a separate
 * file rather than a parameter on ClaudeProvider.js — ClaudeProvider.js is
 * the 'full' pipeline's Reasoning Provider and is not touched by this
 * sprint.
 *
 * Lives in 10_Dashboard/ (not 13_Orchestrator/) purely so `@anthropic-ai/sdk`
 * resolves via 10_Dashboard/node_modules, the same reason
 * ClaudeReasoningProvider.js already re-exports ClaudeProvider from here
 * instead of reimplementing it in 12_Provider_Layer.
 */
import Anthropic from '@anthropic-ai/sdk';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync } from 'fs';
import { FEATURE_REPORT_SCHEMA, FEATURE_REPORT_EVIDENCE_SOURCES } from '../../../12_Provider_Layer/capabilities/reasoning/featureReportSchema.js';
import { logInfo, logError } from '../../../shared/logger.mjs';
import { runOpenAIFeatureReasoning } from '../../../11_Benchmark_Engine/modules/analysis/openaiFeatureReasoning.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MODEL = 'claude-opus-5';
const MAX_TOKENS = 8000; // one report for one page, not an 11-deliverable document

// ─── Transient-failure retry policy (V1) ──────────────────────────────────
// Anthropic returns overloaded_error / 5xx under load. By the time reasoning
// runs, navigation + screenshot + Vision + R2 persistence have ALL already
// succeeded — so a transient AI failure should retry HERE, inside the
// provider, and never restart that expensive upstream work.
//
//   attempt 1: normal request
//   retry 1  : ~2s   retry 2: ~5s   retry 3: ~10s   (all ± jitter)
//   4 total attempts max · honours Retry-After if present.
const MAX_ATTEMPTS = 4;
// Overridable only for tests via ANTHROPIC_RETRY_BACKOFF_MS="a,b,c" — never
// documented for production use.
const BACKOFF_MS = (() => {
  const raw = process.env.ANTHROPIC_RETRY_BACKOFF_MS;
  if (raw) {
    const parsed = raw.split(',').map((n) => Number(n.trim())).filter((n) => Number.isFinite(n) && n >= 0);
    if (parsed.length) return parsed;
  }
  return [2000, 5000, 10000];
})();
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504, 529]);
const RETRYABLE_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'ERR_SOCKET_CONNECTION_TIMEOUT']);

function errType(err) {
  return (err && (err.error?.error?.type || err.error?.type || err.type)) || null;
}

/** True only for transient/retryable failures — never for deterministic ones. */
export function isRetryableAnthropicError(err) {
  if (!err) return false;
  const status = typeof err.status === 'number' ? err.status : (typeof err.statusCode === 'number' ? err.statusCode : null);
  const type = errType(err);

  // Deterministic — do NOT retry: auth, invalid request, permission, 4xx.
  if (type && /invalid_request|authentication|permission|not_found|request_too_large/i.test(type)) return false;
  if (status !== null && status >= 400 && status < 500 && status !== 429) return false;

  // Retryable.
  if (type === 'overloaded_error' || type === 'api_error' || type === 'rate_limit_error') return true;
  if (status !== null && RETRYABLE_STATUS.has(status)) return true;
  if (RETRYABLE_CODES.has(err.code)) return true;
  const name = err.name || err.constructor?.name || '';
  if (/^APIConnectionError$|^APIConnectionTimeoutError$|^InternalServerError$/.test(name)) return true;
  if (err.cause && err.cause !== err && isRetryableAnthropicError(err.cause)) return true;
  return false;
}

function retryAfterMs(err) {
  const h = err && err.headers;
  let v;
  try { v = h && (typeof h.get === 'function' ? h.get('retry-after') : (h['retry-after'] ?? h['Retry-After'])); } catch { v = undefined; }
  if (v == null || v === '') return null;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.max(0, Math.min(secs * 1000, 30000));
  const when = Date.parse(v);
  return Number.isFinite(when) ? Math.max(0, Math.min(when - Date.now(), 30000)) : null;
}

const jitter = (ms) => Math.round(ms * (0.75 + Math.random() * 0.5));

/**
 * Runs one Anthropic streamed request; retries ONLY transient failures with
 * bounded exponential backoff. Deterministic errors (and success) return/throw
 * on the first attempt. `sleep` is injectable for tests.
 */
export async function callAnthropicWithRetry(makeRequest, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await makeRequest();
    } catch (err) {
      lastErr = err;
      if (attempt >= MAX_ATTEMPTS || !isRetryableAnthropicError(err)) throw err;
      const reason = errType(err) || err.code || (typeof err.status === 'number' ? `HTTP ${err.status}` : null) || err.message || 'transient error';
      const delayMs = retryAfterMs(err) ?? jitter(BACKOFF_MS[attempt - 1] ?? BACKOFF_MS[BACKOFF_MS.length - 1]);
      logInfo('anthropic_retry', { attempt, maxAttempts: MAX_ATTEMPTS, reason, delayMs });
      await sleep(delayMs);
    }
  }
  throw lastErr;
}

try {
  process.loadEnvFile(join(__dirname, '..', '..', '.env')); // 10_Dashboard/.env
} catch {
  // No .env file present — fall back to whatever is already in process.env.
}

function buildPrompt({ prompt, company, feature, target, previousOutput }) {
  const { url, title, visionFindings, featureStepId, featureStepFound, selectedStep, evidence, navBlocked, navBlockReason, interactionsPerformed, goalTargetStatus, capturedBy } = previousOutput || {};
  const didInteract = Array.isArray(interactionsPerformed) && interactionsPerformed.length > 0;
  // The capture step saves <shot>.part1.png only for a full-page capture.
  const fullPage = !!(evidence?.screenshotPath && existsSync(`${evidence.screenshotPath}.part1.png`));
  const captured = fullPage ? 'the full page (top to bottom, up to a height limit)' : 'one viewport';
  const lines = ['## Feature Benchmark Context', ''];
  lines.push(`THE PRODUCT UNDER ANALYSIS IS: ${company || '(unknown)'}`);
  lines.push(`Its official website domain: ${target?.benchmark_target_url || url || '(unknown)'}`);
  lines.push(`Requested feature: ${feature}`);
  lines.push('');
  lines.push('Do NOT describe, name, or analyse any other company or product as the subject of this report. If the evidence below appears to be a different company than the one named above, state that clearly in summary_markdown, set feature_found to false, and still put the requested company name in analyzed_company.');
  lines.push('');
  lines.push(`Mapped CLAUDE.md journey step: ${featureStepId || '(no journey step matched this feature keyword)'}`);
  lines.push(`Evidence shows the requested feature directly: ${featureStepFound ? 'yes' : 'no — the evidence below is the homepage / base page for this same company'}`);
  if (featureStepFound === true) {
    lines.push(`Navigation reached and verified the requested "${feature}" surface, and the screenshot is of that surface.`);
    lines.push('Set feature_found to true and evidence_source to OBSERVED unless the screenshot shows a different company,');
    lines.push(`an error page, or a blocking overlay. The single-${fullPage ? 'capture' : 'viewport'} capture is a limitation — record it in`);
    lines.push('evidence_limitations; it is NOT a reason to set feature_found to false.');
  }
  if (evidence) lines.push(`Evidence type: ${evidence.evidenceType} (relevance: ${evidence.relevance})`);
  if (selectedStep) lines.push(`Navigation status of the captured step: ${selectedStep.status}`);
  if (navBlocked) {
    lines.push('');
    lines.push(`NAVIGATION LIMITATION: automated navigation to the "${feature}" surface did NOT complete (reason: ${navBlockReason || 'the planned interaction did not land'}). The screenshot shows where navigation stopped — most likely the homepage or an interstitial — NOT the requested feature. You MUST: set feature_found to false, set evidence_source to "NOT FOUND", and state plainly in the report that the "${feature}" surface could not be reached in this run. Describe only what the captured page shows. Do NOT infer what the "${feature}" surface looks like.`);
  }
  if (url) lines.push(`URL captured: ${url}`);
  if (title) lines.push(`Page title: ${title}`);
  lines.push('');
  lines.push('CAPTURE CONDITIONS (this is the ENTIRE evidence base for the report):');
  lines.push(fullPage
    ? '- ONE full-page capture, top to bottom (up to a height limit), after closing covering popups. Content below the first screen WAS seen; describe it.'
    : '- Exactly ONE screenshot of ONE viewport was captured (typically the initial above-the-fold view). Nothing below the fold was seen.');
  if (capturedBy === 'analyst') {
    lines.push('- To REACH this page, a human analyst navigated the live website manually in a real browser (any form data entered was dummy test data, nothing was submitted or paid) and pressed Capture on this exact page.');
    lines.push('- The screenshot is that SINGLE captured page state. You do not know which clicks the analyst made — describe only what the captured state shows.');
  } else if (didInteract) {
    lines.push(`- To REACH this page, automated goal-driven navigation performed these safe steps with SYNTHETIC test data only (no real personal data, no payment, no login): ${interactionsPerformed.join('; ')}. Navigation outcome: ${goalTargetStatus || 'unknown'}.`);
    lines.push('- The screenshot is the SINGLE final page state after those steps. No further scrolling, hovering, or menu-opening beyond what is listed was performed. Describe only what that final captured state shows.');
  } else {
    lines.push('- ONE page state only. No scrolling, clicking, hovering, typing, menu-opening or any other interaction was performed.');
  }
  lines.push('- NO navigation/referrer/traffic-source metadata exists. You do NOT know how a user reached this page. Never state or imply an acquisition channel (e.g. "arrived from a Google ad", "paid-search landing", "came from search"). It is not in evidence.');
  if (visionFindings) {
    lines.push('', 'Structural findings from Vision (pixel-level detection only — NOT judgment, NOT opinion, NOT proof of anything off-screen):', '```json', JSON.stringify(visionFindings, null, 2), '```');
  }
  lines.push('');
  lines.push('EVIDENCE DISCIPLINE — every sentence in the report must fall into one of:');
  lines.push('- OBSERVED: directly visible in the captured screenshot / present in Vision findings. Factual claims may ONLY come from here.');
  lines.push('- INFERRED: a reasonable interpretation that is NOT proven. Allowed only when genuinely useful, and must be explicitly worded as inference ("this likely…", "this suggests…"). An inference must never be restated later as a fact.');
  lines.push('- NOT OBSERVED: you could not tell from this evidence. Do not claim a global absence. Scope every absence to the capture, e.g. "No booking widget is visible in the captured evidence" — NOT "the homepage has no booking widget"; "X was not visible in the captured evidence" — NOT "the airline does not offer X".');
  lines.push('');
  lines.push('You MAY make UX judgments, but each must be grounded in an OBSERVED fact (state the observation, then the interpretation). Example: Observed — "a cookie-consent dialog covers much of the viewport"; Interpretation — "this adds friction at entry". That is valid. "The user arrived via paid search" is NOT valid — no metadata proves it.');
  lines.push('');
  lines.push('DEPTH — the reader is a senior UX designer. Generic advice is worthless to them.');
  lines.push('- The screenshot images are attached. Look at them directly; the Vision findings are only an index.');
  lines.push('- Every strength, friction and recommendation must name a specific element of THIS page (quote its visible label or text, and say where it sits). If a sentence would be equally true of most websites, delete it.');
  lines.push('- Look at: visual hierarchy, the primary task and what competes with it, content order down the page, grouping and spacing, consistency between components, CTA wording, form inputs and defaults, trust signals, urgency or promotional patterns, readability and contrast, language/currency cues, and any AI feature.');
  lines.push('- Judge against widely accepted UX principles and name the principle. Do not claim facts about other companies or products.');
  lines.push('- A report is REJECTED if any sentence says "has no", "there is no", "lacks", "is missing", "is absent" or "does not show/offer/provide". This applies to every bullet, table cell and sub-section. Describe what IS there, or write "no X is visible in the capture".');
  lines.push('- Never report pixel values, contrast ratios or other measurements you cannot take from an image.');
  lines.push('');
  lines.push('STRUCTURE the report in markdown, each section under a "## " heading with exactly these titles, in this order:');
  lines.push('## What was observed — two or three sentences: what kind of page it is and the main task it pushes.');
  lines.push('## Evidence — one line noting this is a single capture of ' + captured + ' of `' + (url || 'the page') + '` (the screenshot itself is shown in the UI, do not describe it as missing).');
  lines.push('## Page walkthrough — every visible section of the page from top to bottom. One "### " sub-heading per section, each with: what it contains, what works, what gets in the way.');
  lines.push('## UX/UI strengths — 3 to 6 bullets, each "- **short title** — explanation naming the element".');
  lines.push('## UX/UI friction points — 3 to 8 bullets, most severe first, each "- **short title** — Severity: High, Medium or Low. What happens to the user and why".');
  lines.push('## Benchmark assessment — a markdown table with columns | Area | Rating | Why |, rating exactly Strong, Moderate or Weak, for: Visual hierarchy, Primary task, Content order, Navigation, Consistency, Trust, Readability.');
  lines.push('## Recommendations — 3 to 7 items, highest priority first. Each item is a numbered line with a bold title, followed by three indented lines with no bullet characters:');
  lines.push('1. **Action as a short title**');
  lines.push('   Priority: High, Medium or Low. Effort: Small, Medium or Large.');
  lines.push('   Why: the user problem it solves and the concrete change to make.');
  lines.push('   Evidence: the element on the page that shows the problem.');
  lines.push('## Evidence limitations — explicitly state the analysis is based on a capture of ' + captured + ', one state, no interactions with the page, and note any overlay (e.g. cookie banner) that blocked part of the view. Do not hide limitations.');
  lines.push('');
  lines.push('If the requested surface was not reached, keep the report short: skip the walkthrough, assessment and recommendations rather than filling them.');
  lines.push('');
  lines.push('Write ONE benchmark report for THIS company only. If the feature was not directly observed, say so honestly, set feature_found to false and evidence_source appropriately (e.g. NOT FOUND) — do not invent content. Also fill evidence_limitations with a one-sentence summary of the capture constraints.');
  lines.push('', '---', '');
  return `${lines.join('\n')}${prompt}`;
}

// ─── Provider dispatch (REASONING_PROVIDER) ────────────────────────────────
// Same env-driven-dispatch-with-a-default pattern already used for
// NAVIGATION_MODE elsewhere in this codebase. Default stays "anthropic" so
// existing behaviour (and the tests that exercise it) is unchanged unless
// REASONING_PROVIDER is explicitly set — e.g. Render sets it to "openai"
// when the Anthropic account has no credit. Prompt construction is
// single-sourced here (buildPrompt) so both providers see identical
// instructions; only the model call + response parsing differ.
export async function runFeatureReasoning({ prompt, company, feature, target, previousOutput }) {
  const providerName = (process.env.REASONING_PROVIDER || 'anthropic').trim().toLowerCase();
  if (providerName !== 'anthropic' && providerName !== 'claude' && providerName !== 'openai') {
    return { status: 'failed', error: `Unknown REASONING_PROVIDER "${process.env.REASONING_PROVIDER}". Expected "anthropic" or "openai".` };
  }

  const augmentedPrompt = buildPrompt({ prompt, company, feature, target, previousOutput });
  const images = readCaptureImages(previousOutput?.evidence?.screenshotPath);

  if (providerName === 'openai') {
    return runOpenAIFeatureReasoning({ augmentedPrompt, images });
  }
  return runFeatureReasoningAnthropic({ augmentedPrompt, images });
}

/** The captured page as base64 PNGs: its full-page slices if any, else the screenshot. */
function readCaptureImages(screenshotPath) {
  if (!screenshotPath) return [];
  const parts = [];
  while (existsSync(`${screenshotPath}.part${parts.length + 1}.png`)) parts.push(`${screenshotPath}.part${parts.length + 1}.png`);
  const paths = parts.length ? parts : [screenshotPath].filter(existsSync);
  return paths.map((p) => readFileSync(p).toString('base64'));
}

async function runFeatureReasoningAnthropic({ augmentedPrompt, images = [] }) {
  if (!process.env.ANTHROPIC_API_KEY) {
    return { status: 'failed', error: 'ANTHROPIC_API_KEY is not set. Add it to 10_Dashboard/.env or the environment.' };
  }

  const anthropicStartedAt = Date.now();
  logInfo('Anthropic request starting', { model: MODEL, maxTokens: MAX_TOKENS });
  try {
    const client = new Anthropic();
    // Transient overload / 5xx is retried inside this call — see
    // callAnthropicWithRetry. Navigation / screenshot / Vision / R2 are NOT
    // re-run: this is the only thing that repeats.
    const message = await callAnthropicWithRetry(() =>
      client.messages.stream({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        messages: [{
          role: 'user',
          content: images.length
            ? [
                ...images.map((data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } })),
                { type: 'text', text: augmentedPrompt },
              ]
            : augmentedPrompt,
        }],
        output_config: { format: { type: 'json_schema', schema: FEATURE_REPORT_SCHEMA } },
      }).finalMessage()
    );
    logInfo('Anthropic request finished', { durationMs: Date.now() - anthropicStartedAt, stopReason: message.stop_reason });

    if (message.stop_reason === 'refusal') {
      const errMsg = `Claude refused the request${message.stop_details?.category ? ` (category: ${message.stop_details.category})` : ''}.`;
      logError('Feature Reasoning: model refused', { error: errMsg });
      return { status: 'failed', error: errMsg };
    }
    if (message.stop_reason === 'max_tokens') {
      const errMsg = `Response was truncated at max_tokens (${MAX_TOKENS}) before the JSON output completed.`;
      logError('Feature Reasoning: truncated at max_tokens', { error: errMsg });
      return { status: 'failed', error: errMsg };
    }

    const raw = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    let data;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      logError('Feature Reasoning: response was not valid JSON', err);
      return { status: 'failed', error: `Reasoning output could not be parsed as JSON: ${err.message}` };
    }

    const errors = [];
    if (typeof data.analyzed_company !== 'string' || !data.analyzed_company.trim()) errors.push('analyzed_company must be a non-empty string');
    if (typeof data.feature_found !== 'boolean') errors.push('feature_found must be a boolean');
    if (!FEATURE_REPORT_EVIDENCE_SOURCES.includes(data.evidence_source)) errors.push(`evidence_source invalid: ${data.evidence_source}`);
    if (typeof data.summary_markdown !== 'string' || !data.summary_markdown.trim()) errors.push('summary_markdown must be a non-empty string');
    if (typeof data.evidence_limitations !== 'string' || !data.evidence_limitations.trim()) errors.push('evidence_limitations must be a non-empty string');
    if (errors.length) {
      const errMsg = `Feature Reasoning output failed schema validation: ${errors.join('; ')}`;
      logError('Feature Reasoning: schema validation failed', { error: errMsg });
      return { status: 'failed', error: errMsg };
    }

    return { status: 'completed', data };
  } catch (err) {
    // Logged with full stack, but still resolved (not rethrown) as
    // {status:'failed'} — this preserves the existing AgentProvider-style
    // contract featureReasoningStage.js depends on (a resolved failure
    // shape, not a thrown error, is what that caller checks for).
    logError('Anthropic request threw', err, { durationMs: Date.now() - anthropicStartedAt });
    return { status: 'failed', error: err.message };
  }
}
