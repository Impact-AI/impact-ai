// SPDX-License-Identifier: Apache-2.0

// Fixture workload (ES module): the same application as mastra.cjs, written with import.

import { Mastra } from '@mastra/core/mastra';
import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { Observability, MastraStorageExporter } from '@mastra/observability';
import { z } from 'zod';
import serve from './serve.cjs';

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
  'esm'
);
