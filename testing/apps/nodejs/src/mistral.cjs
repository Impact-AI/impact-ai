// SPDX-License-Identifier: Apache-2.0
'use strict';

// Fixture workload (CommonJS): Mistral's SDK (an ES module package, loaded with require), chat completions whole and
// streamed, against an OpenAI-compatible stub (STUB_URL).

const { Mistral } = require('@mistralai/mistralai');
const serve = require('./serve.cjs');

const client = new Mistral({ apiKey: 'test-key', serverURL: process.env.STUB_URL, retryConfig: { strategy: 'none' } });
const messages = (prompt) => [
  { role: 'system', content: 'be brief' },
  { role: 'user', content: prompt },
];

serve(
  {
    mistral: async (prompt) => {
      const response = await client.chat.complete({ model: 'mistral-small-latest', messages: messages(prompt) });
      return String(response.choices[0].message.content);
    },
    'mistral-stream': async (prompt) => {
      const stream = await client.chat.stream({ model: 'mistral-small-latest', messages: messages(prompt) });
      let text = '';
      for await (const event of stream) text += (event.data.choices[0].delta.content || '');
      return text;
    },
  },
  'cjs'
);
