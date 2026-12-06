// SPDX-License-Identifier: Apache-2.0
'use strict';

// Fixture workload (CommonJS): LangChain.js with a chat model that calls an OpenAI-compatible stub (STUB_URL), and, when
// LangGraph.js is installed, a graph of one model node.

const { ChatOpenAI } = require('@langchain/openai');
const serve = require('./serve.cjs');

const model = new ChatOpenAI({
  model: 'gpt-4o-mini',
  apiKey: 'sk-test',
  configuration: { baseURL: process.env.STUB_URL + '/v1' },
  maxRetries: 0,
});

const handlers = {
  langchain: async (prompt) => {
    const reply = await model.invoke([
      ['system', 'be brief'],
      ['human', prompt],
    ]);
    return String(reply.content);
  },
};

try {
  const { StateGraph, MessagesAnnotation, START, END } = require('@langchain/langgraph');
  const graph = new StateGraph(MessagesAnnotation)
    .addNode('model', async (state) => ({ messages: [await model.invoke(state.messages)] }))
    .addEdge(START, 'model')
    .addEdge('model', END)
    .compile();
  handlers.langgraph = async (prompt) => {
    const result = await graph.invoke({ messages: [['system', 'be brief'], ['human', prompt]] });
    return String(result.messages[result.messages.length - 1].content);
  };
} catch (error) {
  if (error && error.code !== 'MODULE_NOT_FOUND') throw error;
}

serve(handlers, 'cjs');
