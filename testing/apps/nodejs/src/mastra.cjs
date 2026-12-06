// SPDX-License-Identifier: Apache-2.0
'use strict';

// Fixture workload (CommonJS): Mastra, an agent that calls an OpenAI-compatible provider (the stub) and, for `mastra-tool`, a
// tool. The application configures Mastra's observability with Mastra's own storage exporter and nothing else: what reaches
// the mock is what the image registered with it.

const { Mastra } = require('@mastra/core/mastra');
const { Agent } = require('@mastra/core/agent');
const { createTool } = require('@mastra/core/tools');
const { Observability, MastraStorageExporter } = require('@mastra/observability');
const { z } = require('zod');
const serve = require('./serve.cjs');

const model = { id: 'openai/gpt-4o-mini', url: process.env.STUB_URL + '/v1', apiKey: 'sk-test' };
const lookup = createTool({
  id: 'lookup',
  description: 'Look something up',
  inputSchema: z.object({ q: z.string() }),
  execute: async ({ q }) => 'found ' + JSON.stringify(q),
});
const mastra = new Mastra({
  agents: {
    plain: new Agent({ id: 'plain', name: 'plain', instructions: 'Answer briefly.', model }),
    withTool: new Agent({ id: 'with-tool', name: 'with-tool', instructions: 'Use the tool.', model, tools: { lookup } }),
  },
  observability: new Observability({ configs: { default: { serviceName: 'fixture', exporters: [new MastraStorageExporter()] } } }),
});

serve(
  {
    mastra: async (prompt) => (await mastra.getAgent('plain').generate(prompt)).text,
    'mastra-tool': async (prompt) => (await mastra.getAgent('withTool').generate(prompt)).text,
  },
  'cjs'
);
