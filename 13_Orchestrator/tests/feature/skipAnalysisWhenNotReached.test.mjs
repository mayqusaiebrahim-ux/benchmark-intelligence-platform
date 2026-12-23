/**
 * When navigation stops short of the requested feature, the completion gate
 * rejects the run anyway (target_reached=false). The Vision stage must stop
 * BEFORE the paid Vision call instead of buying Vision + Reasoning for a
 * report that is thrown away.
 *
 * Real case: Mindtrip "AI Chat" ended max_steps_exceeded on the homepage, yet
 * Vision and Reasoning both ran before the gate failed it.
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

let visionCalls = 0;
mock.module('../../../12_Provider_Layer/registry/ProviderRegistry.js', {
  namedExports: {
    getVisionProvider: () => ({
      describe: async () => { visionCalls++; return { success: true, findings: { page_type: 'chat' }, jsonPath: null }; },
    }),
  },
});

const { featureVisionStage, selectEvidence, shouldStopBeforeVision } = await import('../../stages/featureVisionStage.js');
const { resolveFeatureIntent } = await import('../../featureNavigation/featureIntent.js');

const dir = mkdtempSync(join(tmpdir(), 'notreached-'));
const shot = join(dir, '01_step.png');
writeFileSync(shot, 'png');

const target = Object.freeze({
  company: 'Mindtrip', slug: 'mindtrip', feature: 'AI Chat',
  url: 'https://mindtrip.ai/', domain: 'mindtrip.ai', requestId: 'req_test_notreached',
});
const intent = resolveFeatureIntent('AI Chat');

const notReachedStep = {
  step_id: intent.stepId, status: 'failed', page_url: 'https://mindtrip.ai/', screenshot_path: shot,
  goal: { targetStatus: 'max_steps_exceeded', targetReached: false, blocker: 'agent used its 25 step budget', deepestUrl: 'https://mindtrip.ai/' },
};
const reachedStep = {
  ...notReachedStep, status: 'success', page_url: 'https://mindtrip.ai/chat',
  goal: { targetStatus: 'target_reached', targetReached: true, interactionsPerformed: [] },
};

test('not-reached evidence is flagged to stop before Vision', () => {
  const { evidence } = selectEvidence({ steps: [notReachedStep], target, intent });
  assert.equal(evidence.navBlocked, true);
  assert.equal(shouldStopBeforeVision(evidence, {}), true);
});

test('reached evidence is analysed as before', () => {
  const { evidence } = selectEvidence({ steps: [reachedStep], target, intent });
  assert.equal(shouldStopBeforeVision(evidence, {}), false);
});

test('ANALYSE_UNREACHED_PAGES=1 restores the old behaviour', () => {
  const { evidence } = selectEvidence({ steps: [notReachedStep], target, intent });
  assert.equal(shouldStopBeforeVision(evidence, { ANALYSE_UNREACHED_PAGES: '1' }), false);
});

test('stage throws TARGET_NOT_REACHED and never calls the Vision provider', async () => {
  visionCalls = 0;
  await assert.rejects(
    featureVisionStage.execute({ target, previousOutput: { steps: [notReachedStep] } }),
    /TARGET_NOT_REACHED: .*max_steps_exceeded/,
  );
  assert.equal(visionCalls, 0);
});

test('stage still calls Vision when the target was reached', async () => {
  visionCalls = 0;
  const out = await featureVisionStage.execute({ target, previousOutput: { steps: [reachedStep] } });
  assert.equal(visionCalls, 1);
  assert.equal(out.featureStepFound, true);
});
