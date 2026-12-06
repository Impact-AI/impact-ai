// SPDX-License-Identifier: Apache-2.0

// Fixture workload (ES module): the same server as ai.cjs, written with import.

import { generateText, streamText } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import serve from './serve.cjs';

const provider = createOpenAI({ apiKey: 'sk-test', baseURL: process.env.STUB_URL + '/v1' });

serve(
  {
    ai: async (prompt) => {
      const result = await generateText({ model: provider.chat('gpt-4o-mini'), system: 'be brief', prompt, maxRetries: 0 });
      return result.text;
    },
    'ai-off': async (prompt) => {
      const result = await generateText({
        model: provider.chat('gpt-4o-mini'),
        system: 'be brief',
        prompt,
        maxRetries: 0,
        telemetry: { isEnabled: false },
      });
      return result.text;
    },
    'ai-stream': async (prompt) => {
      const result = streamText({ model: provider.chat('gpt-4o-mini'), system: 'be brief', prompt, maxRetries: 0 });
      let text = '';
      for await (const part of result.textStream) text += part;
      return text;
    },
  },
  'esm'
);
