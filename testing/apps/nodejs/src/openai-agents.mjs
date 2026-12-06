// SPDX-License-Identifier: Apache-2.0

// Fixture workload (ES module): the same server as openai-agents.cjs, written with import.

import { Agent, run, tool, setDefaultOpenAIClient, setOpenAIAPI } from '@openai/agents';
import OpenAI from 'openai';
import serve from './serve.cjs';

setDefaultOpenAIClient(new OpenAI({ apiKey: 'sk-test', baseURL: process.env.STUB_URL + '/v1', maxRetries: 0 }));
setOpenAIAPI('responses');

const lookup = tool({
  name: 'lookup',
  description: 'Look something up',
  parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false },
  strict: true,
  execute: async () => 'found',
});

const agent = new Agent({ name: 'Helper', instructions: 'be brief', model: 'gpt-4o-mini', tools: [lookup] });

serve(
  {
    'openai-agents': async (prompt) => {
      const result = await run(agent, prompt);
      return String(result.finalOutput);
    },
  },
  'esm'
);
