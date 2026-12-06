// SPDX-License-Identifier: Apache-2.0
'use strict';

// Fixture workload (CommonJS): Amazon Bedrock Runtime through the AWS SDK v3, Converse and InvokeModel, whole and streamed,
// against the stub (STUB_URL). The SDK's own HTTP/2 handler is replaced by the HTTP/1.1 one, which the stub speaks.

const {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
  InvokeModelCommand,
  InvokeModelWithResponseStreamCommand,
} = require('@aws-sdk/client-bedrock-runtime');
const { NodeHttpHandler } = require('@smithy/node-http-handler');
const serve = require('./serve.cjs');

const MODEL = 'anthropic.claude-3-haiku-20240307-v1:0';
const client = new BedrockRuntimeClient({
  region: 'us-east-1',
  endpoint: process.env.STUB_URL,
  credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
  requestHandler: new NodeHttpHandler(),
  maxAttempts: 1,
});

const claude = (prompt) =>
  JSON.stringify({
    anthropic_version: 'bedrock-2023-05-31',
    max_tokens: 64,
    system: 'be brief',
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
  });

serve(
  {
    bedrock: async (prompt) => {
      const reply = await client.send(
        new ConverseCommand({ modelId: MODEL, system: [{ text: 'be brief' }], messages: [{ role: 'user', content: [{ text: prompt }] }] })
      );
      return reply.output.message.content[0].text;
    },
    'bedrock-stream': async (prompt) => {
      const reply = await client.send(
        new ConverseStreamCommand({ modelId: MODEL, system: [{ text: 'be brief' }], messages: [{ role: 'user', content: [{ text: prompt }] }] })
      );
      let text = '';
      for await (const event of reply.stream) text += (event.contentBlockDelta && event.contentBlockDelta.delta.text) || '';
      return text;
    },
    'bedrock-invoke': async (prompt) => {
      const reply = await client.send(new InvokeModelCommand({ modelId: MODEL, contentType: 'application/json', body: claude(prompt) }));
      return JSON.parse(Buffer.from(reply.body).toString('utf8')).content[0].text;
    },
    'bedrock-invoke-stream': async (prompt) => {
      const reply = await client.send(
        new InvokeModelWithResponseStreamCommand({ modelId: MODEL, contentType: 'application/json', body: claude(prompt) })
      );
      let text = '';
      for await (const event of reply.body) {
        if (!event.chunk) continue;
        const part = JSON.parse(Buffer.from(event.chunk.bytes).toString('utf8'));
        text += (part.delta && part.delta.text) || '';
      }
      return text;
    },
  },
  'cjs'
);
