import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchWithBurstRetry } from '../../../11_Benchmark_Engine/modules/browserLauncher.js';

const limited = () => new Response('{"message":"burst rate limit. You can try again in 23 seconds."}', { status: 429 });

test('a 429 waits the advertised time and tries again', async () => {
  const replies = [limited(), new Response('{}', { status: 201 })];
  const waits = [];
  const resp = await fetchWithBurstRetry('u', {}, { fetchImpl: async () => replies.shift(), sleep: async (ms) => waits.push(ms) });
  assert.equal(resp.status, 201);
  assert.deepEqual(waits, [25000]);
});

test('it gives up after the last attempt and returns the 429', async () => {
  let calls = 0;
  const resp = await fetchWithBurstRetry('u', {}, { fetchImpl: async () => { calls++; return limited(); }, sleep: async () => {} });
  assert.equal(resp.status, 429);
  assert.equal(calls, 4);
});
