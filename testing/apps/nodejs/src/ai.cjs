// SPDX-License-Identifier: Apache-2.0
'use strict';

// Fixture workload (CommonJS): the Vercel AI SDK (an ES module package, loaded with require) calling an OpenAI-compatible
// stub (STUB_URL) through its OpenAI provider. No telemetry of its own is set up.

const { generateText, streamText } = require('ai');
const { createOpenAI } = require('@ai-sdk/openai');
const serve = require('./serve.cjs');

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
  'cjs'
);
