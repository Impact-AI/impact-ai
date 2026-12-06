// SPDX-License-Identifier: Apache-2.0
'use strict';

// Fixture workload (CommonJS): an Amazon Bedrock agent through the AWS SDK v3 (InvokeAgent, which answers as an event
// stream), against the stub (STUB_URL).

const { BedrockAgentRuntimeClient, InvokeAgentCommand } = require('@aws-sdk/client-bedrock-agent-runtime');
const { NodeHttpHandler } = require('@smithy/node-http-handler');
const serve = require('./serve.cjs');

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
  'cjs'
);
