/**
 * A human-verification gate the site itself shows (Turnstile / hCaptcha /
 * reCAPTCHA modal) is a block, not the requested page.
 *
 * Real case: mindtrip.ai/chat served headless Chromium an "Additional
 * Verification — Please complete the verification to proceed" modal with a
 * Cloudflare Turnstile checkbox. The detector missed it, so the navigation
 * agent spent its whole 25-call budget and the run still paid for Vision and
 * Reasoning on a captcha.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectBlockedPage } from '../../runtime/pageBlockDetector.js';
import { markBlockedSteps } from '../../stages/navigationRunnerStage.js';

const MINDTRIP_CHAT_GATE = `<html><head><title>mindtrip</title>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onloadTurnstileCallback&amp;render=explicit" id="turnstile-script"></script>
</head><body><div id="root"></div>
<div role="dialog"><button aria-label="Close">×</button><h2>Additional Verification</h2>
<p>Help us keep our platform safe. Please complete the verification to proceed.</p>
<div><input type="hidden" name="cf-turnstile-response" id="cf-chl-widget_response"></div></div>
</body></html>`;

const LONG_PAGE_WITH_INVISIBLE_TURNSTILE = `<html><head><title>Plan a trip</title>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script></head><body>
${'<section><h2>Where to next?</h2><p>Plan your trip with AI. Compare hotels, flights and things to do, and save everything to one itinerary. Email verification keeps your account safe.</p></section>'.repeat(60)}
<input type="hidden" name="cf-turnstile-response"></body></html>`;

const SHORT_LOGIN_WITH_RECAPTCHA = `<html><head><title>Sign in</title><script src="https://www.google.com/recaptcha/api.js"></script></head>
<body><h1>Sign in</h1><form><input type="email"><input type="password"><textarea name="g-recaptcha-response" style="display:none"></textarea><button>Continue</button></form></body></html>`;

const WORDING_WITHOUT_WIDGET = `<html><head><title>Help</title></head><body><h1>Account help</h1>
<p>If we ask you to complete the verification to proceed, check your email for a code.</p></body></html>`;

test('detectBlockedPage: the Mindtrip chat Turnstile modal is a human-verification block', () => {
  const r = detectBlockedPage({ url: 'https://mindtrip.ai/chat', title: 'mindtrip', html: MINDTRIP_CHAT_GATE });
  assert.equal(r.blocked, true);
  assert.equal(r.id, 'human_verification');
  assert.match(r.reason, /complete the verification/i);
});

test('detectBlockedPage: a long real page that loads Turnstile invisibly is NOT blocked', () => {
  assert.equal(detectBlockedPage({ url: 'https://example.com/', html: LONG_PAGE_WITH_INVISIBLE_TURNSTILE }).blocked, false);
});

test('detectBlockedPage: a short login page with a reCAPTCHA field but no human-check wording is NOT blocked', () => {
  assert.equal(detectBlockedPage({ url: 'https://example.com/login', html: SHORT_LOGIN_WITH_RECAPTCHA }).blocked, false);
});

test('detectBlockedPage: the wording alone, with no verification widget, is NOT blocked', () => {
  assert.equal(detectBlockedPage({ url: 'https://example.com/help', html: WORDING_WITHOUT_WIDGET }).blocked, false);
});

test('markBlockedSteps: a step the agent stopped at a bot gate counts as blocked even though it "failed"', () => {
  const steps = [{
    step_id: 'step_04_ai_interaction',
    status: 'failed',
    page_url: 'https://mindtrip.ai/',
    error: "Blocked by the website's bot protection: the page asks to \"Please complete the verification\"",
    goal: { targetStatus: 'blocked_bot_protection', targetReached: false, blocker: "Blocked by the website's bot protection: the page asks to \"Please complete the verification\"" },
  }];
  const blocked = markBlockedSteps(steps);
  assert.equal(blocked.length, 1);
  assert.equal(steps[0].status, 'blocked');
  assert.equal(steps[0].goal.targetStatus, 'blocked_bot_protection');
  // the prefix is not doubled
  assert.equal((steps[0].error.match(/Blocked by the website's bot protection/g) || []).length, 1);
});

test('markBlockedSteps: an ordinary failed step (not a bot gate) is still left alone', () => {
  const steps = [{ step_id: 's', status: 'failed', page_url: 'https://mindtrip.ai/', goal: { targetStatus: 'max_steps_exceeded' } }];
  assert.equal(markBlockedSteps(steps).length, 0);
  assert.equal(steps[0].status, 'failed');
});
