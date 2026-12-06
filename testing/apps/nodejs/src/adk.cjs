// SPDX-License-Identifier: Apache-2.0
'use strict';

// Fixture workload (CommonJS): Google's Agent Development Kit for TypeScript, one agent on a Gemini model, against the stub
// (STUB_URL). The agent's own spans are the library's: the workload sets up no tracing.

process.env.GOOGLE_GEMINI_BASE_URL = process.env.STUB_URL;
process.env.GEMINI_API_KEY = 'test-key';

const { LlmAgent, InMemoryRunner, isFinalResponse } = require('@google/adk');
const serve = require('./serve.cjs');

const agent = new LlmAgent({ name: 'helper', model: 'gemini-2.5-flash', description: 'Answers briefly', instruction: 'be brief' });
const runner = new InMemoryRunner({ agent, appName: 'fixture' });

serve(
  {
    adk: async (prompt) => {
      const session = await runner.sessionService.createSession({ appName: 'fixture', userId: 'user-1' });
      let text = '';
      for await (const event of runner.runAsync({ userId: 'user-1', sessionId: session.id, newMessage: { role: 'user', parts: [{ text: prompt }] } })) {
        if (isFinalResponse(event) && event.content && event.content.parts) text += event.content.parts.map((part) => part.text || '').join('');
      }
      return text;
    },
  },
  'cjs'
);
