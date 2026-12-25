/**
 * openaiComparison — OpenAI side of the cross-site ranking call. Lives here so
 * the `openai` package resolves from 11_Benchmark_Engine/node_modules (as for
 * openaiFeatureReasoning.js, whose model setting it shares).
 */
import OpenAI from 'openai';
import { resolveFeatureReasoningModel } from './openaiFeatureReasoning.js';
import { logInfo, logError } from '../../../shared/logger.mjs';

export async function runOpenAIComparison({ prompt, images = [], schema }) {
  if (!process.env.OPENAI_API_KEY) return { status: 'failed', error: 'OPENAI_API_KEY is not set.' };
  const { model } = resolveFeatureReasoningModel();
  try {
    const client = new OpenAI({ maxRetries: 0 });
    const response = await client.responses.create({
      model,
      input: [{
        role: 'user',
        content: [
          ...images.flatMap((i) => [
            { type: 'input_text', text: `Screenshot of ${i.name}:` },
            { type: 'input_image', image_url: `data:image/png;base64,${i.image.toString('base64')}`, detail: 'high' },
          ]),
          { type: 'input_text', text: prompt },
        ],
      }],
      text: { format: { type: 'json_schema', name: 'site_comparison', schema, strict: true } },
    });
    logInfo('comparison request finished', { model, inputTokens: response.usage?.input_tokens ?? null, outputTokens: response.usage?.output_tokens ?? null });
    return { status: 'completed', data: JSON.parse(response.output_text) };
  } catch (err) {
    logError('comparison request failed', err, { model });
    return { status: 'failed', error: err.message };
  }
}
