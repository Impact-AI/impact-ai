// SPDX-License-Identifier: Apache-2.0

// Fixture workload (ES module): the same server as bedrock-agent.cjs, written with import.

import { BedrockAgentRuntimeClient, InvokeAgentCommand } from '@aws-sdk/client-bedrock-agent-runtime';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import serve from './serve.cjs';

const client = new BedrockAgentRuntimeClient({
  region: 'us-east-1',
  endpoint: process.env.STUB_URL,
  credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
  requestHandler: new NodeHttpHandler(),
  maxAttempts: 1,
});

serve(
  {
    'bedrock-agent': async (prompt) => {
      const reply = await client.send(
        new InvokeAgentCommand({ agentId: 'AGENT12345', agentAliasId: 'ALIAS12345', sessionId: 'session-1', inputText: prompt })
      );
      let text = '';
      for await (const event of reply.completion) text += event.chunk ? Buffer.from(event.chunk.bytes).toString('utf8') : '';
      return text;
    },
  },
  'esm'
);
