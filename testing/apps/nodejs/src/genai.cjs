// SPDX-License-Identifier: Apache-2.0
'use strict';

// Fixture workload (CommonJS): Google's Gen AI SDK for the Gemini API, whole and streamed, against the stub (STUB_URL), and,
// with GOOGLE_GENAI_USE_VERTEXAI_STUB set, in its Vertex AI mode.

const { GoogleGenAI } = require('@google/genai');
const serve = require('./serve.cjs');

const vertex = Boolean(process.env.GOOGLE_GENAI_USE_VERTEXAI_STUB);
const client = new GoogleGenAI(
  vertex
    ? { vertexai: true, project: 'demo-project', location: 'us-central1', googleAuthOptions: { credentials: { client_email: 'a@b.c', private_key: 'x' } }, httpOptions: { baseUrl: process.env.STUB_URL } }
    : { apiKey: 'test-key', httpOptions: { baseUrl: process.env.STUB_URL } }
);
const config = { systemInstruction: 'be brief', temperature: 0.2 };

serve(
  {
    genai: async (prompt) => {
      const response = await client.models.generateContent({ model: 'gemini-2.5-flash', contents: prompt, config });
      return response.text;
    },
    'genai-stream': async (prompt) => {
      const stream = await client.models.generateContentStream({ model: 'gemini-2.5-flash', contents: prompt, config });
      let text = '';
      for await (const chunk of stream) text += chunk.text;
      return text;
    },
  },
  'cjs'
);
