/**
 * autonomous_navigator/autonomousNavigator — AGENT-FIRST open-ended navigation.
 *
 * The browser agent (Stagehand v3 `agent().execute()`, DOM tool mode) decides
 * WHAT to click / type / select next. OUR code owns:
 *   - the task objective (agentInstructions)
 *   - deterministic safety (safetyPolicy: injected guard + Node-side probe)
 *   - the step / time budget
 *   - synthetic data (safeSyntheticProfile → Stagehand `variables`, never logged)
 *   - independent target verification (targetVerifier → feature detectors)
 *   - evidence capture (evidenceCapture)
 *   - telemetry (navigationTelemetry: agent_nav_* events)
 *
 * Result shape matches goal_navigator's runGoalNavigation() so the rest of the
 * Navigation Runner / Feature Vision pipeline is unchanged.
 *
 * BUDGET MODEL (fixed after the "aborted at 25s" incident):
 *   startedAt        — process enters runAutonomousNavigation()
 *   agentStartedAt   — agent.execute() is actually called (AFTER Stagehand init
 *                      + first navigation). THE AGENT BUDGET IS MEASURED FROM
 *                      HERE, so slow session creation never eats navigation time.
 *   agentDeadline    = agentStartedAt + agentMaxMs
 *   sessionDeadline  = startedAt + browserbaseSessionTimeoutMs - evidenceReserveMs
 *   The run aborts at whichever deadline is first; evidenceReserveMs is always
 *   subtracted from the END so the terminal screenshot can be taken.
 */
import { buildSystemPrompt, buildAgentInstruction } from './agentInstructions.js';
import { toAgentVariables, buildTestProfile } from './safeSyntheticProfile.js';
import { SAFETY_INIT_SCRIPT, drainDomSafetyBlocks, safetyProbe } from './safetyPolicy.js';
import { verifyTarget, acceptCompletion } from './targetVerifier.js';
import { describeFieldStates } from './genericVerifier.js';
import { buildObservation, resolveClickable, settle as settlePage, playwrightAdapter } from '../goal_navigator/playwrightAdapter.js';
import { isSearchPrerequisiteRequired, runSearchPrerequisite } from './searchPrerequisite.js';
import { makeTelemetry, scrub } from './navigationTelemetry.js';
import { makeEvidenceStore } from './evidenceCapture.js';
import { logInfo, logWarn, logError } from '../../../shared/logger.mjs';
import { isRemoteProvider, readRemoteBrowserConfig } from '../remoteBrowserConfig.js';
import { detectBlockedPage } from '../../../13_Orchestrator/runtime/pageBlockDetector.js';

export class AgentNavUnavailableError extends Error {
  constructor(msg) { super(msg); this.name = 'AgentNavUnavailableError'; }
}

const TARGET_STATUS = {
  REACHED: 'target_reached',
  SAFETY: 'safety_boundary',
  AUTH: 'blocked_auth_or_booking_reference',
  BLOCKER: 'unrecoverable_blocker',
  MAX_STEPS: 'max_steps_exceeded',
  MAX_TIME: 'max_time_exceeded',
  // The site put a bot-protection / human-verification gate in front of the
  // page. The agent can never get past it (and must not try), so the run
  // stops at once instead of spending the rest of its AI-call budget.
  BOT_BLOCKED: 'blocked_bot_protection',
};
export { TARGET_STATUS };

/** Is the agent's current page a bot-protection gate? Never throws. */
async function currentPageBlock(page) {
  try {
    const [html, title] = await Promise.all([page.content(), page.title()]);
    return detectBlockedPage({ url: safeUrl(page), title, html });
  } catch {
    return { blocked: false };
  }
}

// A deep multi-step journey needs real navigation time. Below this = misconfig.
const MIN_DEEP_BUDGET_MS = 120 * 1000;

// Coarse, safe intent label per Stagehand tool (for agent_nav_action telemetry).
const INTENT_BY_TOOL = {
  act: 'perform a semantic action', fillForm: 'fill form fields', click: 'click at a screen location',
  type: 'type at a screen location', fillFormVision: 'fill fields visually', dragAndDrop: 'drag and drop',
  clickAndHold: 'click and hold', ariaTree: 'read the accessibility tree', extract: 'extract page data',
  goto: 'navigate to a URL', scroll: 'scroll the page', keys: 'press keys', navback: 'go back',
  screenshot: 'look at the page', think: 'reason about the next step', wait: 'wait for the page', done: 'finish',
};

// Cost-audit finding: maxSteps IS Stagehand's own native model-step ceiling
// (agent.execute({maxSteps}) → the AI SDK's stepCountIs(maxSteps) inside
// Stagehand's V3AgentHandler) — one step there is one real model call. A
// separate "AI call counter" that tried to track this independently could
// only ever drift from Stagehand's own count or require patching
// node_modules; neither is acceptable. So MAX_NAV_AI_CALLS is enforced by
// feeding the SAME native ceiling a (possibly tighter) number — see
// resolveEffectiveLimits()'s `effectiveMaxSteps` — never a second loop.
const DEFAULT_MAX_STEPS = 25;             // was 40 — conservative default, still overridable
const DEFAULT_MAX_NAV_AI_CALLS = 25;      // hard ceiling on real agent model steps, independent knob

export const DEFAULT_AGENT_LIMITS = Object.freeze({
  maxSteps: DEFAULT_MAX_STEPS,      // deep multi-step journeys need room; still bounded
  maxNavAiCalls: DEFAULT_MAX_NAV_AI_CALLS,
  maxMs: 3 * 60 * 1000,       // 180_000 — usable AGENT budget, from agentStartedAt (was 420_000; fail fast). Override: AGENT_NAV_MAX_MS
  evidenceReserveMs: 25 * 1000,
  probeIntervalMs: 6000,
  // Universal stuck detector: if the generic page-state fingerprint is
  // unchanged across this many consecutive watchdog ticks WHILE the agent is
  // still taking actions, abort (production once wasted 43 actions on one state).
  maxStuckTicks: 4,
});

/** ms the underlying Browserbase session is allowed to live (default 15 min). */
export function browserbaseSessionTimeoutMs() {
  const secs = Number(process.env.BROWSERBASE_SESSION_TIMEOUT_SECS || 900);
  return (Number.isFinite(secs) && secs > 0 ? secs : 900) * 1000;
}

// ─── Stagehand v3.7.3 SUPPORTED CONFIGURATION ────────────────────────────
// We pass `signal` to agent.execute() for our hard runtime budget. Stagehand
// rejects experimental execute options (signal / callbacks / excludeTools / …)
// unless BOTH `disableAPI: true` AND `experimental: true` are set on the
// constructor (validateExperimentalFeatures.js → ExperimentalNotConfiguredError,
// which was the exact production failure). In that mode Stagehand's agent
// orchestration runs LOCALLY in our Node process while the browser still runs
// remotely on Browserbase — and there is NO Stagehand API client, so no second
// session and no `model: "auto"` (auto is API-only; v3.js throws otherwise).
export const STAGEHAND_DISABLE_API = true;
export const STAGEHAND_EXPERIMENTAL = true;

// Provider → env var that must hold the key (subset of Stagehand's
// providerEnvVarMap — the providers we support here).
const PROVIDER_KEY_ENV = {
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'GOOGLE_API_KEY'],
};

function firstEnv(names) {
  for (const n of names) if (process.env[n]) return n;
  return null;
}

// Models Stagehand v3.7.3 marks HYBRID-capable (DOM + coordinate/visual tools).
// Verbatim from node_modules/@browserbasehq/stagehand/…/types/private/agent.js
// HYBRID_CAPABLE_MODEL_PATTERNS. A model id containing one of these gets both
// the DOM toolset AND the visual/coordinate toolset in hybrid mode.
const HYBRID_CAPABLE_PATTERNS = ['gemini-3', 'claude', 'gpt-5.4', 'gpt-5.5', 'gpt-5.6'];
const isHybridCapable = (model) => HYBRID_CAPABLE_PATTERNS.some((p) => String(model || '').includes(p));

// Deterministic, explicit production default — cost-audit finding: the
// previous "no AGENT_NAV_MODEL set → pick whichever provider key happens to
// be present (Anthropic first, then Google, then OpenAI DOM-only)" chain let
// an unrelated ANTHROPIC_API_KEY silently switch the navigation provider
// with no explicit configuration anywhere. Confirmed against the exact
// installed Stagehand 3.7.3: node_modules/@browserbasehq/stagehand/dist/esm/
// lib/v3/agent/AgentProvider.js's modelToAgentProviderMap lists
// "gpt-5.6-luna" verbatim (mapped to "openai"), and v3AgentHandler.js's own
// hybrid gate (`HYBRID_CAPABLE_MODEL_PATTERNS.some(p => modelId.includes(p))`)
// matches it via the "gpt-5.6" pattern — so this default is hybrid-capable
// in this exact installed version, not merely assumed compatible.
export const DEFAULT_AGENT_NAV_MODEL = 'openai/gpt-5.6-luna';

/**
 * Concrete agent model + provider + interaction mode. NEVER "auto" (invalid
 * with disableAPI/experimental).
 *
 * Resolution is now a SINGLE explicit rule, not a provider-key priority
 * chain: AGENT_NAV_MODEL if set, else DEFAULT_AGENT_NAV_MODEL. The mere
 * presence of ANTHROPIC_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY no longer
 * has any effect on WHICH model is chosen — only on whether the chosen
 * model's required key is actually available (validateAgentConfiguration()
 * fails loudly, with a clear reason, if it is not; it never silently swaps
 * to a different provider). Anthropic/Google remain fully usable, but only
 * via an explicit `AGENT_NAV_MODEL=anthropic/...` / `google/...` value.
 */
export function detectAgentLlm() {
  const explicit = process.env.AGENT_NAV_MODEL || DEFAULT_AGENT_NAV_MODEL;
  if (explicit === 'auto') return { provider: 'auto', model: 'auto', keyEnv: null, agentMode: 'dom', hybridCapable: false };
  const provider = explicit.includes('/') ? explicit.split('/')[0] : 'openai';
  const base = { provider, model: explicit, keyEnv: firstEnv(PROVIDER_KEY_ENV[provider] || []) };
  const hybridCapable = isHybridCapable(base.model);
  return { ...base, hybridCapable, agentMode: hybridCapable ? 'hybrid' : 'dom' };
}

function agentUsesBrowserbase() {
  // Mirrors browserLauncher.js: needs the API key + browserbase provider.
  return !!process.env.BROWSERBASE_API_KEY
    && (process.env.BROWSER_PROVIDER || 'local').toLowerCase() === 'browserbase';
}

/**
 * Programmatic pre-flight: is the Stagehand agent configuration SUPPORTED and
 * runnable in this environment? Runs BEFORE any Browserbase session is opened.
 * @returns {{ ok, reason?, agentProvider?, agentModel?, disableAPI, experimental, agentMode?, browser? }}
 */
export function validateAgentConfiguration() {
  const base = { disableAPI: STAGEHAND_DISABLE_API, experimental: STAGEHAND_EXPERIMENTAL };
  const browserbase = agentUsesBrowserbase();
  const local = (process.env.BROWSER_PROVIDER || 'local').toLowerCase() === 'local';
  const remote = isRemoteProvider();
  if (!browserbase && !local && !remote) {
    return { ...base, ok: false, reason: `BROWSER_PROVIDER="${process.env.BROWSER_PROVIDER}" is not a supported agent browser (need "browserbase", "local" or "remote")` };
  }
  if (browserbase && !process.env.BROWSERBASE_API_KEY) {
    return { ...base, ok: false, reason: 'BROWSER_PROVIDER=browserbase but BROWSERBASE_API_KEY is not set' };
  }
  if (remote) {
    const rc = readRemoteBrowserConfig();
    if (!rc.ok) return { ...base, ok: false, reason: rc.error };
  }
  const llm = detectAgentLlm();
  if (!llm) {
    return { ...base, ok: false, reason: `no agent LLM key — set one of ${Object.values(PROVIDER_KEY_ENV).flat().join(' / ')} (needed because disableAPI:true runs the model locally)` };
  }
  if (llm.model === 'auto') {
    return { ...base, ok: false, reason: 'model "auto" is only valid with the Stagehand API (disableAPI:false); this integration runs disableAPI:true — set AGENT_NAV_MODEL to a concrete "provider/model"' };
  }
  if (!llm.keyEnv) {
    return { ...base, ok: false, reason: `model "${llm.model}" needs a ${llm.provider} key in one of ${(PROVIDER_KEY_ENV[llm.provider] || ['?']).join(' / ')}` };
  }
  if (process.env.AGENT_NAV_REQUIRE_HYBRID === 'true' && (llm.agentMode || 'dom') !== 'hybrid') {
    return { ...base, ok: false, reason: `AGENT_NAV_REQUIRE_HYBRID=true but the resolved model "${llm.model}" is DOM-only (not hybrid-capable) — set ANTHROPIC_API_KEY, a hybrid-capable AGENT_NAV_MODEL, or unset AGENT_NAV_REQUIRE_HYBRID` };
  }
  // The ONLY execute options this integration passes are: instruction, maxSteps,
  // variables (not experimental-gated), signal + callbacks.onStepFinish
  // (experimental-gated — covered by experimental:true). Never excludeTools,
  // output, messages, stream, or streaming-only callbacks.
  return {
    ...base,
    ok: true,
    agentProvider: llm.provider,
    agentModel: llm.model,
    agentMode: llm.agentMode || 'dom',            // 'hybrid' (DOM + visual) or 'dom'
    hybridCapable: !!llm.hybridCapable,
    browser: browserbase ? 'browserbase' : (remote ? 'remote' : 'local'),
    keyEnv: llm.keyEnv,
  };
}

/** Whether agent-mode CAN run in this environment. */
export function agentModeAvailable() {
  return validateAgentConfiguration().ok;
}

// MAX_NAV_AI_CALLS env override — same override pattern as AGENT_NAV_MODEL.
// Only ever tightens/loosens the ceiling passed to Stagehand's OWN
// maxSteps; it is not a second counter.
function envMaxNavAiCalls() {
  const raw = process.env.MAX_NAV_AI_CALLS;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

// AGENT_NAV_MAX_MS env override for the agent time budget (ms). Same
// precedence as MAX_NAV_AI_CALLS: explicit `limits.maxMs` > env > default.
// A value below MIN_DEEP_BUDGET_MS is still clamped up (with a warning) below.
function envAgentMaxMs() {
  const raw = process.env.AGENT_NAV_MAX_MS;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/** Compute + sanity-check the effective limits. Never returns a budget < MIN. */
export function resolveEffectiveLimits(limits = {}) {
  const L = { ...DEFAULT_AGENT_LIMITS, ...limits };
  if (!(Number.isFinite(limits.maxMs) && limits.maxMs > 0)) {
    L.maxMs = envAgentMaxMs() ?? DEFAULT_AGENT_LIMITS.maxMs;
  }
  const sessionMs = browserbaseSessionTimeoutMs();
  // The deep-journey floor. Tests pass minBudgetMs:0 to exercise short budgets;
  // production never does.
  const minBudgetMs = Number.isFinite(L.minBudgetMs) ? L.minBudgetMs : MIN_DEEP_BUDGET_MS;
  let agentMaxMs = Math.round(L.maxMs);
  const warnings = [];

  // maxNavAiCalls: explicit `limits.maxNavAiCalls` > MAX_NAV_AI_CALLS env >
  // default. effectiveMaxSteps is the tighter of the two ceilings — this IS
  // the hard AI-call budget: it's the exact number handed to Stagehand's own
  // `agent.execute({ maxSteps })`, which the installed SDK already enforces
  // natively (stepCountIs) as real model-call steps, not watchdog ticks.
  const maxNavAiCalls = Number.isFinite(limits.maxNavAiCalls) && limits.maxNavAiCalls > 0
    ? Math.floor(limits.maxNavAiCalls)
    : (envMaxNavAiCalls() ?? DEFAULT_AGENT_LIMITS.maxNavAiCalls);
  const maxSteps = Number.isFinite(L.maxSteps) && L.maxSteps > 0 ? Math.floor(L.maxSteps) : DEFAULT_AGENT_LIMITS.maxSteps;
  const effectiveMaxSteps = Math.max(1, Math.min(maxSteps, maxNavAiCalls));

  if (!Number.isFinite(agentMaxMs) || agentMaxMs < minBudgetMs) {
    warnings.push(`configured agent budget ${agentMaxMs}ms is below the ${minBudgetMs}ms deep-journey minimum — using the default`);
    agentMaxMs = Math.max(DEFAULT_AGENT_LIMITS.maxMs, minBudgetMs);
  }
  // Evidence reserve can NEVER become the effective budget. Cap it at 1/6.
  let evidenceReserveMs = Math.min(Math.max(0, Math.round(L.evidenceReserveMs)), Math.floor(agentMaxMs / 6));
  if (evidenceReserveMs !== L.evidenceReserveMs) {
    warnings.push(`evidence reserve clamped ${L.evidenceReserveMs}→${evidenceReserveMs}ms so it can't consume the navigation budget`);
  }
  // The agent budget + reserve must fit inside the infra session.
  const maxBySession = sessionMs - evidenceReserveMs - 30_000; // 30s headroom for init/goto
  if (agentMaxMs > maxBySession && maxBySession >= MIN_DEEP_BUDGET_MS) {
    warnings.push(`agent budget ${agentMaxMs}ms exceeds what the ${Math.round(sessionMs / 1000)}s Browserbase session allows — reduced to ${maxBySession}ms`);
    agentMaxMs = maxBySession;
  }
  return {
    maxSteps,
    maxNavAiCalls,
    // The number actually passed to agent.execute({ maxSteps }) — the real,
    // native, Stagehand-enforced ceiling on model calls for this run.
    effectiveMaxSteps,
    probeIntervalMs: L.probeIntervalMs,
    maxStuckTicks: Number.isFinite(L.maxStuckTicks) ? L.maxStuckTicks : DEFAULT_AGENT_LIMITS.maxStuckTicks,
    agentMaxMs,
    evidenceReserveMs,
    browserbaseSessionTimeoutMs: sessionMs,
    warnings,
  };
}

const STAGEHAND_DEFAULT_VIEWPORT = { width: 1288, height: 711 }; // Stagehand 3.7.3 v3.js DEFAULT_VIEWPORT

/** Stagehand localBrowserLaunchOptions for LOCAL (launch) or REMOTE (attach over CDP). Pure — for tests. */
export function buildLocalAgentBrowserOptions() {
  if (isRemoteProvider()) {
    const rc = readRemoteBrowserConfig();
    return { cdpUrl: rc.url || undefined, cdpHeaders: rc.headers || undefined, viewport: { ...STAGEHAND_DEFAULT_VIEWPORT } };
  }
  return { headless: true, args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'] };
}

/**
 * The Stagehand constructor options this integration uses. Pure — exported so
 * a test can prove we pass the SUPPORTED combination (disableAPI:true +
 * experimental:true, a concrete non-"auto" model) and nothing that
 * validateExperimentalFeatures.js would reject.
 */
export function buildStagehandConstructorOptions() {
  const llm = detectAgentLlm();
  const useBrowserbase = agentUsesBrowserbase();
  const sessionSecs = Math.round(browserbaseSessionTimeoutMs() / 1000);
  return {
    env: useBrowserbase ? 'BROWSERBASE' : 'LOCAL',
    apiKey: process.env.BROWSERBASE_API_KEY || undefined,
    projectId: process.env.BROWSERBASE_PROJECT_ID || undefined,
    browserbaseSessionCreateParams: useBrowserbase
      ? { ...(process.env.BROWSERBASE_PROJECT_ID ? { projectId: process.env.BROWSERBASE_PROJECT_ID } : {}), timeout: sessionSecs }
      : undefined,
    // LOCAL only. Stagehand 3.7.3's launchLocalChrome() defaults to
    // headless:false and chrome-launcher adds only --disable-setuid-sandbox,
    // so on a display-less Linux host (Render) Chrome exits at once and the
    // CDP poll fails with ECONNREFUSED 127.0.0.1:<random port>. These two
    // settings mirror what Playwright's working chromium.launch() passes by
    // default on the same host (headless + --no-sandbox). The executable is
    // still resolved by chrome-launcher from CHROME_PATH.
    //
    // REMOTE (BROWSER_PROVIDER=remote): attach to the browser worker's
    // Chromium over CDP instead of launching one here. Stagehand only applies
    // its default 1288x711 viewport when it launches Chrome itself, so the
    // same viewport is passed explicitly to keep the agent's screenshot /
    // coordinate space unchanged.
    localBrowserLaunchOptions: useBrowserbase ? undefined : buildLocalAgentBrowserOptions(),
    model: (llm && llm.model) || 'openai/gpt-4.1-mini',
    disableAPI: STAGEHAND_DISABLE_API,       // true  — SUPPORTED path for `signal`
    experimental: STAGEHAND_EXPERIMENTAL,    // true  — SUPPORTED path for `signal` / callbacks
    verbose: 0,
    disablePino: true,
    selfHeal: true,
  };
}

/** The agent() config this integration passes (mode is dynamic). Pure — for tests. */
export function buildAgentConfig() {
  const llm = detectAgentLlm();
  return { mode: (llm && llm.agentMode) || 'dom', model: (llm && llm.model) || undefined };
}

/** The agent.execute() options this integration passes. Pure — exported for tests. */
export function buildAgentExecuteOptionShape() {
  // Presence only — real instruction/variables/signal/callbacks filled at call time.
  return { instruction: true, maxSteps: true, variables: true, signal: true, callbacks: { onStepFinish: true } };
}

async function defaultStagehandFactory({ logger }) {
  const mod = await import('@browserbasehq/stagehand');
  const Stagehand = mod.Stagehand || mod.V3 || (mod.default && (mod.default.Stagehand || mod.default.V3));
  if (!Stagehand) throw new AgentNavUnavailableError('@browserbasehq/stagehand did not export Stagehand/V3');
  // disableAPI:true + experimental:true — SUPPORTED path. Browser stays remote
  // on Browserbase; Stagehand's agent loop + model calls run locally (a
  // concrete model + provider key, resolved by Stagehand from the env).
  return new Stagehand({
    ...buildStagehandConstructorOptions(),
    systemPrompt: buildSystemPrompt(),
    logger: (line) => { try { logger?.('stagehand', { level: line.level, message: scrub(line.message) }); } catch { /* ignore */ } },
  });
}

/**
 * @param {object} args
 * @param {string} args.startingUrl
 * @param {string} args.company
 * @param {string} args.feature        user-facing label (any website / any feature)
 * @param {string} [args.detectorKey]  a goal_navigator/featureDetectors key when
 *                                     the feature is one of the known set; null
 *                                     for an arbitrary feature (generic verifier)
 * @param {object} [args.profile]
 * @param {object} [args.limits]
 * @param {Function} [args.stagehandFactory]  test seam
 */
export async function runAutonomousNavigation({
  startingUrl, company, feature, detectorKey = null,
  entryPoints = [],   // hints only: likely homepage links toward the target (from Discovery)
  profile = buildTestProfile(),
  limits = {},
  stagehandFactory = defaultStagehandFactory,
} = {}) {
  if (!feature) throw new AgentNavUnavailableError('runAutonomousNavigation requires a feature label');
  const verifierTarget = detectorKey || feature; // safetyProbe / genericVerify key off this

  // ── PRE-FLIGHT: reject an unsupported Stagehand configuration BEFORE any
  //    Browserbase session is opened. Never waste a remote session to
  //    discover an SDK config error.
  const cfg = validateAgentConfiguration();
  if (!cfg.ok) throw new AgentNavUnavailableError(`Stagehand agent configuration is not usable: ${cfg.reason}`);
  logInfo('agent_nav_config', {
    feature,
    agentProvider: cfg.agentProvider,
    agentModel: cfg.agentModel,
    modelSource: process.env.AGENT_NAV_MODEL ? 'env' : 'default',
    stagehandDisableAPI: cfg.disableAPI,
    stagehandExperimental: cfg.experimental,
    agentMode: cfg.agentMode,
    browser: cfg.browser,
  });
  if (cfg.agentMode !== 'hybrid') {
    logWarn('agent_nav_mode_degraded', {
      feature,
      agentModel: cfg.agentModel,
      agentMode: cfg.agentMode,
      detail: 'running DOM-only: no hybrid-capable model resolved (set ANTHROPIC_API_KEY or AGENT_NAV_MODEL). Complex custom widgets are likely to fail.',
    });
  }

  const eff = resolveEffectiveLimits(limits);
  for (const w of eff.warnings) logWarn('agent_nav_budget_adjusted', { feature, detail: w });

  const startedAt = Date.now();
  const tel = makeTelemetry({ feature, detectorKey, startedAt });
  const evidence = makeEvidenceStore(company || feature);
  const interactionsPerformed = [];
  const classificationsSeen = new Set(['AGENT_DECISION']);
  const safetyBlocks = [];
  let deepestUrl = startingUrl || null;
  let stopReason = null;
  let stopStatus = null;
  let weAborted = false;              // did OUR code call controller.abort()?
  let lastStateSig = null;
  let watchdogVerify = null;
  let agentStartedAt = null;
  let prerequisite = null;

  const llm = detectAgentLlm();
  const perf = (phase, t0, extra) => tel.perf(phase, Date.now() - t0, extra);
  let agentStepCount = 0;

  let sh;
  const controller = new AbortController();
  let agentDeadlineTimer = null;
  let sessionDeadlineTimer = null;
  let watchdog = null;

  const abortRun = (status, reason) => {
    stopStatus = stopStatus || status;
    stopReason = stopReason || reason;
    weAborted = true;
    try { controller.abort(); } catch { /* ignore */ }
  };

  const finish = (status, reason, verify) => {
    const v = verify || watchdogVerify || {};
    const res = {
      navigator: 'agent',
      targetStatus: status,
      targetReached: status === TARGET_STATUS.REACHED,
      feature: feature || null,
      detectorKey,
      deepestUrl: (v && v.url) || deepestUrl,
      deepestHeadings: (v && v.observation && v.observation.headings) || [],
      confidence: (v && v.confidence) || 'none',
      actionsTaken: interactionsPerformed.length,
      elapsedMs: Date.now() - startedAt,
      interactionsPerformed,
      classificationsSeen: [...classificationsSeen],
      blocker: status === TARGET_STATUS.REACHED ? null : (reason || `"${feature}" was not reached (${status})`),
      detector: v && v.reached ? { key: detectorKey || null, method: v.method || null, confidence: v.confidence, signals: v.signals } : null,
      agentMode: cfg.agentMode,
      verifierMethod: (v && v.method) || null,
      agentActionsEmitted: agentStepCount,
      safetyBlocks,
      evidence: null,
    };
    tel.stop({ status, targetReached: res.targetReached, confidence: res.confidence, reason: res.blocker || '', url: res.deepestUrl, actionsCompleted: interactionsPerformed.length });
    return res;
  };

  try {
    tel.start({
      startingUrl, provider: cfg.agentProvider, model: cfg.agentModel,
      stagehandDisableAPI: cfg.disableAPI, stagehandExperimental: cfg.experimental,
      agentMaxMs: eff.agentMaxMs,
      agentMaxSteps: eff.effectiveMaxSteps,
      agentMaxNavAiCalls: eff.maxNavAiCalls,
      evidenceReserveMs: eff.evidenceReserveMs,
      browserbaseSessionTimeoutMs: eff.browserbaseSessionTimeoutMs,
      // effective deadline (from run start): min(sessionEnd - reserve, initHeadroom + agentBudget)
      effectiveDeadlineMs: Math.min(eff.browserbaseSessionTimeoutMs - eff.evidenceReserveMs, 60_000 + eff.agentMaxMs),
    });

    // ── phase: stagehand_init ───────────────────────────────────────────
    let t0 = Date.now();
    sh = await stagehandFactory({ logger: (ev, d) => logInfo(ev, d) });
    await sh.init();
    perf('stagehand_init', t0);

    const page = pageOf(sh);
    if (!page) throw new AgentNavUnavailableError('Stagehand session did not expose a page');

    try { await page.addInitScript(SAFETY_INIT_SCRIPT); } catch (e) { logError('agent_nav: addInitScript failed', e); }

    // ── phase: initial_navigation ──────────────────────────────────────
    t0 = Date.now();
    await page.goto(startingUrl, { waitUntil: 'domcontentloaded' }).catch(() => page.goto(startingUrl).catch(() => {}));
    deepestUrl = safeUrl(page) || startingUrl;
    perf('initial_navigation', t0);
    await evidence.milestone(page, 'entry');

    // NOTE: no separate consent act() here — it cost ~5-10s of pre-loop LLM
    // time. The agent's system prompt already instructs it to dismiss
    // cookie/consent banners as its first move, inside the measured budget.

    // ── overall session bound (from run start) — a hard ceiling so a hung
    //    agent/API call can't outlive the Browserbase session. ────────────
    const sessionCeilingMs = eff.browserbaseSessionTimeoutMs - eff.evidenceReserveMs - (Date.now() - startedAt);
    if (sessionCeilingMs > 5000) {
      sessionDeadlineTimer = setTimeout(() => abortRun(TARGET_STATUS.MAX_TIME, `hit the Browserbase session ceiling (~${Math.round(eff.browserbaseSessionTimeoutMs / 1000)}s) before reaching "${feature}"`), sessionCeilingMs);
    }

    // ── phase: search_prerequisite — deterministic trip-search fill + submit,
    //    only for a downstream target on a flight-search page. Bounded by its
    //    own timeout, runs BEFORE agentStartedAt (so it never consumes the
    //    agent budget), and never fails the run: any outcome hands off to the
    //    agent on whatever page state exists.
    prerequisite = await runPrerequisiteIfNeeded(page, { detectorKey, profile });

    // ── phase: agent_create ────────────────────────────────────────────
    t0 = Date.now();
    const instruction = buildAgentInstruction({ company, feature, startingUrl, entryPoints, searchAlreadySubmitted: !!(prerequisite && prerequisite.submitted) });
    const variables = toAgentVariables(profile);
    // mode: 'hybrid' (DOM + visual/coordinate tools) when the model supports it,
    // else 'dom'. Stagehand v3.7.3 filterTools() gives hybrid BOTH toolsets.
    const agent = sh.agent({ systemPrompt: buildSystemPrompt(), mode: cfg.agentMode, model: cfg.agentModel });
    perf('agent_create', t0);
    tel.agentReady({ model: cfg.agentModel, provider: cfg.agentProvider, mode: cfg.agentMode });

    // One agent_nav_action per LLM step, showing mode + a coarse intent (no
    // synthetic values). onStepFinish is an AI-SDK step callback (allowed with
    // experimental:true).
    // DIAGNOSTIC (temporary — see PHASE 1 instrumentation below): records
    // when each agent action actually completed, so the watchdog debug log
    // can show the delta between "agent finished acting" and "watchdog
    // sampled the page", to prove/disprove a sampling-timing race.
    let lastActionAt = null;
    let lastActionType = null;
    const onStepFinish = (stepInfo) => {
      try {
        agentStepCount += 1;
        const calls = (stepInfo && stepInfo.toolCalls) || [];
        const first = Array.isArray(calls) && calls[0];
        const toolName = (first && (first.toolName || first.type)) || 'think';
        const dom = new Set(['act', 'fillForm', 'ariaTree', 'extract', 'goto', 'scroll', 'keys', 'navback', 'screenshot', 'think', 'wait', 'done']);
        const interactionMode = toolName === 'think' || toolName === 'wait' || toolName === 'done'
          ? cfg.agentMode
          : (dom.has(toolName) ? 'dom' : 'hybrid');
        tel.action({
          stepNumber: agentStepCount,
          mode: interactionMode,
          actionType: scrub(toolName),
          intent: scrub(INTENT_BY_TOOL[toolName] || toolName),
          toolCount: Array.isArray(calls) ? calls.length : 0,
          currentUrl: safeUrl(page),
        });
        lastActionAt = Date.now();
        lastActionType = scrub(toolName);
        // Cost audit trail: one line per real model call (one step = one call).
        const resp = (stepInfo && stepInfo.response) || {};
        const hdrs = resp.headers || {};
        logInfo('agent_nav_ai_call', {
          stage: 'navigation',
          step: agentStepCount,
          maxNavAiCalls: eff.effectiveMaxSteps,
          model: resp.modelId || cfg.agentModel,
          modelSource: process.env.AGENT_NAV_MODEL ? 'env' : 'default',
          requestId: hdrs['x-request-id'] || null,
          responseId: resp.id || null,
        });
      } catch { /* telemetry must never break the run */ }
    };

    // Watchdog: independent verification + safety + UNIVERSAL STUCK DETECTION,
    // parallel to the agent.
    let stuckFingerprint = null;
    let stuckTicks = 0;
    let stuckStepAtStart = 0;
    let watchdogTickCount = 0;
    watchdog = setInterval(async () => {
      try {
        const tickAt = Date.now();
        const v = await verifyTarget(page, detectorKey, { featureLabel: feature });
        watchdogTickCount += 1;
        watchdogVerify = v;
        deepestUrl = v.url || deepestUrl;
        tel.state(v);
        tel.targetCheck(v);

        // Opt-in watchdog trace (AGENT_NAV_WATCHDOG_DEBUG=true) — silent by
        // default, no cost/noise in normal production logs. Proved its worth
        // diagnosing a real bug (elementCount frozen at 6 for an entire run
        // because a widget was rendered in a child frame page.evaluate()
        // never reached — see buildObservation() in playwrightAdapter.js) so
        // it stays available for the same class of issue in the future. No
        // raw input values, no sensitive text — only the already-hashed/
        // bucketed field signatures pageStateFingerprint() itself uses.
        if (process.env.AGENT_NAV_WATCHDOG_DEBUG === 'true') {
          logInfo('agent_nav_watchdog_debug', {
            tick: watchdogTickCount,
            agentStepCount,
            currentUrl: v.url,
            fingerprint: v.fingerprint,
            previousFingerprint: stuckFingerprint,
            fingerprintChanged: v.fingerprint !== stuckFingerprint,
            stuckTicksBefore: stuckTicks,
            stuckStepAtStart,
            fieldStates: describeFieldStates(v.observation),
            openSuggestions: (v.observation && v.observation.counts && v.observation.counts.openSuggestions) || 0,
            lastActionType,
            msSinceLastAction: lastActionAt ? tickAt - lastActionAt : null,
          });
        }

        const domBlocks = await drainDomSafetyBlocks(page);
        for (const b of domBlocks) { safetyBlocks.push({ ...b, source: 'dom' }); tel.safetyBlock(b.why, 'dom'); }

        const probe = safetyProbe(v.observation, verifierTarget);
        if (probe.violation) {
          safetyBlocks.push({ why: probe.reason, source: 'probe', at: v.url });
          tel.safetyBlock(probe.reason, 'probe');
          abortRun(TARGET_STATUS.SAFETY, `safety boundary: ${probe.reason}`);
          return;
        }
        if (v.reached) {
          abortRun(TARGET_STATUS.REACHED, `target verified (${v.method}): ${v.signals.join('; ')}`);
          return;
        }

        // Bot protection / human verification in front of the page: stop now.
        const block = await currentPageBlock(page);
        if (block.blocked) {
          abortRun(TARGET_STATUS.BOT_BLOCKED, `Blocked by the website's bot protection: ${block.reason}`);
          return;
        }

        // ── UNIVERSAL STUCK DETECTOR — generic page-state fingerprint. ────
        if (v.fingerprint && v.fingerprint === stuckFingerprint) {
          stuckTicks += 1;
          if (stuckTicks === 1) stuckStepAtStart = agentStepCount;
          const actionsSinceStuck = agentStepCount - stuckStepAtStart;
          if (stuckTicks >= eff.maxStuckTicks && actionsSinceStuck >= 3) {
            tel.stuck({ ticks: stuckTicks, actionsSinceStuck, url: v.url, pageKind: v.pageKind, fingerprint: v.fingerprint });
            const others = (v.detectedStates || []).slice(0, 3).join(', ');
            abortRun(TARGET_STATUS.BLOCKER, `the page state did not change after ${actionsSinceStuck} agent actions across ${stuckTicks} checks — the agent could not operate a control on "${v.pageKind || 'this'}" page (${v.url})${others ? `; page shows: ${others}` : ''}`);
            return;
          }
        } else {
          stuckFingerprint = v.fingerprint;
          stuckTicks = 0;
          const sig = v.detectedStates.join('|');
          if (sig && sig !== lastStateSig) { lastStateSig = sig; await evidence.milestone(page, sig.split(':')[0] || 'state'); }
        }

        // Evidence-reserve early stop — measured from AGENT start, not run start.
        if (agentStartedAt && Date.now() - agentStartedAt >= eff.agentMaxMs - eff.evidenceReserveMs) {
          abortRun(TARGET_STATUS.MAX_TIME, `stopped ~${Math.round(eff.evidenceReserveMs / 1000)}s before the ${Math.round(eff.agentMaxMs / 1000)}s agent budget so the deepest page could be captured; "${feature}" was not reached`);
        }
      } catch (err) {
        logError('agent_nav watchdog tick failed', err);
      }
    }, eff.probeIntervalMs);

    // ── phase: agent_execute — THE AGENT BUDGET STARTS NOW ──────────────
    agentStartedAt = Date.now();
    agentDeadlineTimer = setTimeout(
      () => abortRun(TARGET_STATUS.MAX_TIME, `hit the ${Math.round(eff.agentMaxMs / 1000)}s agent navigation budget before reaching "${feature}"`),
      eff.agentMaxMs,
    );
    tel.perf('agent_execute_start', 0, { note: 'agent navigation budget started', agentMaxMs: eff.agentMaxMs });

    let execResult;
    const execT0 = Date.now();
    try {
      // Options passed: instruction + maxSteps + variables (not experimental-
      // gated) + signal + callbacks.onStepFinish (experimental-gated — covered
      // by experimental:true on the constructor). NO excludeTools / output /
      // messages / stream — safety is enforced by SAFETY_INIT_SCRIPT + the
      // watchdog, not by removing tools.
      execResult = await agent.execute({
        instruction,
        // effectiveMaxSteps = min(maxSteps, maxNavAiCalls) — Stagehand's own
        // native step ceiling doubles as the hard AI-call budget; no second
        // loop, no independent counter that could drift from it.
        maxSteps: eff.effectiveMaxSteps,
        variables,
        signal: controller.signal,
        callbacks: { onStepFinish },
      });
    } catch (err) {
      execResult = { _error: err };
    }
    perf('agent_execute', execT0);

    if (watchdog) { clearInterval(watchdog); watchdog = null; }
    if (agentDeadlineTimer) { clearTimeout(agentDeadlineTimer); agentDeadlineTimer = null; }
    if (sessionDeadlineTimer) { clearTimeout(sessionDeadlineTimer); sessionDeadlineTimer = null; }

    if (execResult && Array.isArray(execResult.actions)) {
      for (const a of execResult.actions.slice(0, 60)) {
        interactionsPerformed.push(scrub(a.type ? `${a.type}${a.instruction ? `: ${a.instruction}` : ''}` : JSON.stringify(a)));
      }
      // Fallback proof: if onStepFinish never fired but the result carries
      // actions, emit them post-hoc so a run always shows agent_nav_action
      // when the agent actually did something.
      if (agentStepCount === 0 && execResult.actions.length) {
        for (const a of execResult.actions.slice(0, 60)) {
          agentStepCount += 1;
          tel.action({ stepNumber: agentStepCount, actionType: scrub(a.type || 'action'), currentUrl: a.pageUrl || safeUrl(page) });
        }
      }
    }
    if (execResult && execResult.message) interactionsPerformed.push(`Agent: ${scrub(execResult.message)}`);
    if (execResult && execResult._error) interactionsPerformed.push(`Agent error: ${scrub(execResult._error.message)}`);

    const finalVerify = await verifyTarget(page, detectorKey, { featureLabel: feature });
    deepestUrl = finalVerify.url || deepestUrl;
    tel.targetCheck(finalVerify);
    const gate = acceptCompletion(finalVerify, execResult && execResult.completed);
    const errMsg = execResult && execResult._error ? String(execResult._error.message || execResult._error) : '';
    const isAbortErr = /\b(abort|aborted|the operation was aborted)\b/i.test(errMsg);
    // The agent may also end on its own while standing on a block page.
    const finalBlock = gate.targetReached || weAborted ? { blocked: false } : await currentPageBlock(page);

    let status;
    let reason;
    if (gate.targetReached) {
      status = TARGET_STATUS.REACHED;
      reason = null;
    } else if (stopStatus === TARGET_STATUS.SAFETY) {
      status = TARGET_STATUS.SAFETY;
      reason = stopReason;
    } else if (finalBlock.blocked) {
      status = TARGET_STATUS.BOT_BLOCKED;
      reason = `Blocked by the website's bot protection: ${finalBlock.reason}`;
    } else if (weAborted) {
      // OUR abort (deadline / session ceiling / evidence reserve).
      status = stopStatus || TARGET_STATUS.MAX_TIME;
      reason = stopReason || `run aborted after ${Math.round((Date.now() - startedAt) / 1000)}s`;
    } else if (execResult && execResult._error && isAbortErr) {
      // An abort-shaped error we did NOT cause — a Stagehand / model / infra
      // failure. This is the class of bug that used to hide as "max_time".
      status = TARGET_STATUS.BLOCKER;
      reason = `the browser agent stopped with an abort-shaped error we did not trigger (likely a Stagehand API / model / Browserbase failure): ${scrub(errMsg)}`;
    } else if (execResult && execResult._error) {
      status = TARGET_STATUS.BLOCKER;
      reason = `agent execution error: ${scrub(errMsg)}`;
    } else if (execResult && execResult.completed) {
      status = TARGET_STATUS.BLOCKER;
      reason = `agent reported completion but the ${feature} detector did not confirm it (confidence: ${finalVerify.confidence}); deepest state: ${finalVerify.detectedStates.join(', ') || 'unknown'}`;
    } else {
      status = TARGET_STATUS.MAX_STEPS;
      reason = eff.effectiveMaxSteps < eff.maxSteps
        ? `agent used its ${eff.effectiveMaxSteps}-step AI-call budget (MAX_NAV_AI_CALLS) without reaching "${feature}"`
        : `agent used its ${eff.effectiveMaxSteps} step budget without reaching "${feature}"`;
    }

    if (status !== TARGET_STATUS.REACHED && cfg.agentMode !== 'hybrid') {
      reason = `${reason} (navigation ran DOM-only, not hybrid — custom widgets may be unoperable)`;
    }

    const term = await evidence.captureTerminal(page, status);
    const res = finish(status, reason, finalVerify);
    res.effectiveLimits = eff;
    res.agentActionsEmitted = agentStepCount;
    res.agentConfig = { provider: cfg.agentProvider, model: cfg.agentModel, mode: cfg.agentMode, disableAPI: cfg.disableAPI, experimental: cfg.experimental };
    res.evidence = evidence.result().terminal;
    res.milestones = evidence.result().milestones;
    res.prerequisite = prerequisite;
    // Local deterministic cost telemetry (item 9) — no external send, no
    // extra AI call. navStepsUsed/navAiCallsUsed are the SAME onStepFinish
    // count (agentStepCount) — one real Stagehand model step, not a
    // watchdog tick, and not a second independently-tracked counter.
    res.navBudget = {
      navModel: cfg.agentModel,
      navProvider: cfg.agentProvider,
      navStepsUsed: agentStepCount,
      navAiCallsUsed: agentStepCount,
      maxNavSteps: eff.maxSteps,
      maxNavAiCalls: eff.maxNavAiCalls,
      navAiBudgetExhausted: status === TARGET_STATUS.MAX_STEPS && agentStepCount >= eff.effectiveMaxSteps,
      finalNavigationStatus: status,
    };
    tel.budget(res.navBudget);
    if (term) {
      res.evidenceOverride = { screenshotPath: term.path, pageUrl: term.url, pageTitle: term.title, pageHtml: term.html };
    }
    return res;
  } catch (err) {
    if (err instanceof AgentNavUnavailableError) throw err;
    logError('agent_nav: fatal', err);
    let over = null;
    try { const p = pageOf(sh); if (p) { const t = await evidence.captureTerminal(p, 'crash'); if (t) over = { screenshotPath: t.path, pageUrl: t.url, pageTitle: t.title, pageHtml: t.html }; } } catch { /* ignore */ }
    const res = finish(TARGET_STATUS.BLOCKER, `agent navigation crashed: ${scrub(err.message)}`, watchdogVerify);
    res.effectiveLimits = eff;
    res.agentActionsEmitted = agentStepCount;
    res.agentConfig = { provider: cfg.agentProvider, model: cfg.agentModel, mode: cfg.agentMode, disableAPI: cfg.disableAPI, experimental: cfg.experimental };
    res.evidence = evidence.result().terminal;
    res.navBudget = {
      navModel: cfg.agentModel,
      navProvider: cfg.agentProvider,
      navStepsUsed: agentStepCount,
      navAiCallsUsed: agentStepCount,
      maxNavSteps: eff.maxSteps,
      maxNavAiCalls: eff.maxNavAiCalls,
      navAiBudgetExhausted: false,
      finalNavigationStatus: TARGET_STATUS.BLOCKER,
    };
    tel.budget(res.navBudget);
    if (over) res.evidenceOverride = over;
    return res;
  } finally {
    if (watchdog) clearInterval(watchdog);
    if (agentDeadlineTimer) clearTimeout(agentDeadlineTimer);
    if (sessionDeadlineTimer) clearTimeout(sessionDeadlineTimer);
    try { if (sh && typeof sh.close === 'function') await sh.close(); } catch (e) { logError('agent_nav: stagehand close failed', e); }
  }
}

const PREREQUISITE_TIMEOUT_MS = 45 * 1000;

async function runPrerequisiteIfNeeded(page, { detectorKey, profile }) {
  let observation;
  try { observation = await buildObservation(page); }
  catch (err) { logWarn('agent_nav_prerequisite_skipped', { reason: `observation failed: ${scrub(err.message)}` }); return null; }
  if (!isSearchPrerequisiteRequired({ detectorKey, observation })) return null;

  logInfo('agent_nav_prerequisite_detected', { detectorKey, startingUrl: observation.url || null, pageState: 'flight_search:high' });
  const adapter = playwrightAdapter(page, { logger: { info: (ev, f) => logInfo(ev, f) } });
  const result = await runSearchPrerequisite({
    observe: () => buildObservation(page),
    fill: (descriptor, value, method) => adapter.fill(descriptor, value, method),
    clickControl: async (name) => {
      const hit = await resolveClickable(page, name, { preferContext: ['booking', 'form'], avoidContext: ['header', 'nav', 'footer'] });
      if (!hit || !hit.loc) return false;
      await hit.loc.click({ timeout: 3000 });
      return true;
    },
    settle: () => settlePage(page, { maxMs: 4000 }),
    profile,
    logger: { info: (ev, f) => logInfo(ev, f) },
    timeoutMs: PREREQUISITE_TIMEOUT_MS,
  });
  logInfo('agent_nav_prerequisite_handoff', {
    to: 'autonomous_agent', ok: result.ok, filled: result.filled.map((f) => f.semantic),
    submitted: result.submitted, urlAfter: result.urlAfter, durationMs: result.durationMs,
    reason: result.ok ? null : scrub(result.reason || ''),
  });
  return result;
}

function pageOf(sh) {
  if (!sh) return null;
  try {
    if (sh.context && typeof sh.context.activePage === 'function') return sh.context.activePage();
  } catch { /* ignore */ }
  if (sh.page) return sh.page;
  return null;
}
function safeUrl(page) { try { return page.url(); } catch { return null; } }
