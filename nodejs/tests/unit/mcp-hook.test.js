// SPDX-License-Identifier: Apache-2.0
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mcp = require('../../src/impact/hooks/mcp');
const { fakeApi } = require('./hooks-fakes');

/** A schema as zod 3 and zod 4 hold a request's method: a literal in the shape of the request. */
const v3 = (method) => ({ shape: { method: { _def: { value: method } } } });
const v4 = (method) => ({ shape: { method: { value: method } } });
const fn = (method) => ({ _def: { shape: () => ({ method: { value: method } }) } });

/** The SDK's Server, as far as the hook sees it: setRequestHandler keeps the handler it is given. */
function fakeServer() {
  class Server {
    constructor() {
      this.handlers = {};
    }
    setRequestHandler(schema, handler) {
      this.handlers[mcp.methodOf(schema)] = handler;
    }
  }
  return Server;
}

function setup(contentOn) {
  const { api, tracer, spans } = fakeApi();
  const Server = fakeServer();
  assert.equal(mcp.patchServer({ Server }, { api, tracer, contentOn: () => contentOn !== false }), true);
  return { Server, spans, server: new Server() };
}

test('the method of a request is read from the schema, as zod 3 and zod 4 hold it', () => {
  assert.equal(mcp.methodOf(v3('tools/call')), 'tools/call');
  assert.equal(mcp.methodOf(v4('prompts/get')), 'prompts/get');
  assert.equal(mcp.methodOf(fn('resources/read')), 'resources/read');
  assert.ok(!mcp.methodOf(null));
  assert.ok(!mcp.methodOf({ shape: null }));
});

test('a tool call is a server span named after the tool, with its arguments and its result, and the handler\'s answer is the handler\'s', async () => {
  const { server, spans } = setup();
  server.setRequestHandler(v4('tools/call'), async (request) => ({ content: [{ type: 'text', text: 'found ' + request.params.arguments.q }] }));
  const result = await server.handlers['tools/call']({ params: { name: 'lookup', arguments: { q: 'x' } } });
  assert.deepEqual(result, { content: [{ type: 'text', text: 'found x' }] });
  assert.equal(spans.length, 1);
  assert.equal(spans[0].name, 'tools/call lookup');
  assert.equal(spans[0].kind, 1); // a server span
  assert.equal(spans[0].attributes['gen_ai.operation.name'], 'execute_tool');
  assert.equal(spans[0].attributes['gen_ai.tool.name'], 'lookup');
  assert.equal(spans[0].attributes['gen_ai.tool.call.arguments'], '{"q":"x"}');
  assert.match(spans[0].attributes['gen_ai.tool.call.result'], /found x/);
  assert.equal(spans[0].ended, true);
});

test('prompts/get and resources/read are server spans too; other methods are left alone', async () => {
  const { server, spans } = setup();
  server.setRequestHandler(v3('prompts/get'), () => ({ messages: [] }));
  server.setRequestHandler(v3('resources/read'), () => ({ contents: [] }));
  const ping = () => ({});
  server.setRequestHandler(v3('ping'), ping);
  await server.handlers['prompts/get']({ params: { name: 'greet' } });
  await server.handlers['resources/read']({ params: { uri: 'file:///a' } });
  assert.deepEqual(spans.map((s) => s.name), ['prompts/get greet', 'resources/read file:///a']);
  assert.equal(server.handlers.ping, ping);
});

test('a tool that fails, or answers isError, marks the span with a type and never the message', async () => {
  const { server, spans } = setup();
  server.setRequestHandler(v4('tools/call'), async (request) => {
    if (request.params.name === 'bad') throw new RangeError('secret-token-123');
    return { isError: true, content: [{ type: 'text', text: 'secret-token-123' }] };
  });
  await assert.rejects(server.handlers['tools/call']({ params: { name: 'bad' } }), RangeError);
  await server.handlers['tools/call']({ params: { name: 'soft' } });
  assert.equal(spans[0].attributes['error.type'], 'RangeError');
  assert.equal(spans[1].attributes['error.type'], 'tool_error');
  assert.equal(spans[0].status.code, 2);
  assert.equal(spans[1].status.code, 2);
  assert.equal(JSON.stringify(spans.map((s) => s.attributes)).includes('secret-token-123'), false);
});

test('a synchronous throw is rethrown after the span ends', () => {
  const { server, spans } = setup();
  server.setRequestHandler(v3('tools/call'), () => {
    throw new TypeError('x');
  });
  assert.throws(() => server.handlers['tools/call']({ params: { name: 'sync' } }), TypeError);
  assert.equal(spans[0].ended, true);
  assert.equal(spans[0].attributes['error.type'], 'TypeError');
});

test('with content off, the arguments and the result stay off the span', async () => {
  const { server, spans } = setup(false);
  server.setRequestHandler(v4('tools/call'), async () => ({ content: [{ type: 'text', text: 'answer' }] }));
  await server.handlers['tools/call']({ params: { name: 'lookup', arguments: { q: 'x' } } });
  assert.deepEqual(Object.keys(spans[0].attributes).sort(), ['gen_ai.operation.name', 'gen_ai.tool.name', 'mcp.method.name']);
});

test('the handler runs with the span current, so that what it calls hangs under it', async () => {
  const { api, tracer } = fakeApi();
  const Server = fakeServer();
  mcp.patchServer({ Server }, { api, tracer, contentOn: () => true });
  const server = new Server();
  let seen;
  server.setRequestHandler(v4('tools/call'), async () => {
    seen = api.context.active();
    return {};
  });
  await server.handlers['tools/call']({ params: { name: 'lookup' } });
  assert.equal(seen.span.name, 'tools/call lookup');
});

test('a hook that cannot make its span runs the handler as it was', async () => {
  const { api } = fakeApi();
  const Server = fakeServer();
  mcp.patchServer({ Server }, { api, tracer: { startSpan() { throw new Error('no tracer'); } }, contentOn: () => true });
  const server = new Server();
  server.setRequestHandler(v4('tools/call'), async () => 'plain');
  assert.equal(await server.handlers['tools/call']({ params: { name: 'lookup' } }), 'plain');
});

test('the Server is patched once, however many copies of the module the application loads', () => {
  const { api, tracer } = fakeApi();
  const Server = fakeServer();
  assert.equal(mcp.patchServer({ Server }, { api, tracer, contentOn: () => true }), true);
  assert.equal(mcp.patchServer({ Server }, { api, tracer, contentOn: () => true }), false);
  assert.equal(mcp.patchServer({}, {}), false);
  assert.equal(mcp.patchServer(null, {}), false);
});
