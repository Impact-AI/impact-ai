// SPDX-License-Identifier: Apache-2.0

// Fixture workload (ES module): the same server as mistral.cjs, written with import.

import { Mistral } from '@mistralai/mistralai';
import serve from './serve.cjs';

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
  'esm'
);
