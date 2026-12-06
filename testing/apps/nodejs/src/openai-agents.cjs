// SPDX-License-Identifier: Apache-2.0
'use strict';

// Fixture workload (CommonJS): the OpenAI Agents SDK for TypeScript, an agent with one tool, calling an OpenAI-compatible stub
// (STUB_URL). The SDK's own export of its traces to OpenAI is left as it is, which is on: nothing it sends can arrive (no
// network), and the tests do not look at it.

const { Agent, run, tool, setDefaultOpenAIClient, setOpenAIAPI } = require('@openai/agents');
const OpenAI = require('openai');
const serve = require('./serve.cjs');

const OpenAIClient = OpenAI.OpenAI || OpenAI.default || OpenAI;
setDefaultOpenAIClient(new OpenAIClient({ apiKey: 'sk-test', baseURL: process.env.STUB_URL + '/v1', maxRetries: 0 }));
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
  'cjs'
);
