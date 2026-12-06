// SPDX-License-Identifier: Apache-2.0
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mastra = require('../../src/impact/hooks/mastra');
const { fakeApi } = require('./hooks-fakes');

const CLIENT = 2;

function span(id, type, parent, extra) {
  return Object.assign(
    { id, traceId: 'a'.repeat(32), type, parentSpanId: parent, name: type, startTime: '2026-11-26T10:00:00.000Z', endTime: '2026-11-26T10:00:01.000Z', attributes: {} },
    extra || {}
  );
}

function exporter(contentOn) {
  const { api, tracer, spans } = fakeApi();
  return { spans, api, exporter: new mastra.ImpactMastraExporter({ api, tracer, contentOn: () => contentOn !== false }) };
}

const started = (s) => ({ type: 'span_started', exportedSpan: s });
const ended = (s) => ({ type: 'span_ended', exportedSpan: s });

/** One agent run with one model step with one inference, the way Mastra emits them. */
function run(overrides) {
  const agent = span('agent1', 'agent_run', undefined, { entityId: 'helper', entityName: 'helper', attributes: { model: 'gpt-4o-mini', provider: 'openai' } });
  const generation = span('gen1', 'model_generation', 'agent1', { attributes: { model: 'gpt-4o-mini', provider: 'openai' } });
  const step = span('step1', 'model_step', 'gen1', {
    output: { text: 'Hello from the stub.', toolCalls: [] },
    attributes: { finishReason: 'stop' },
  });
  const inference = span('inf1', 'model_inference', 'step1', {
    attributes: {
      model: 'gpt-4o-mini',
      provider: 'openai',
      responseModel: 'gpt-4o-mini-2026',
      usage: { inputTokens: 7, outputTokens: 5 },
      finishReason: 'stop',
    },
    input: [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: [{ type: 'text', text: 'hi there' }] },
    ],
    output: { text: 'Hello from the stub.', toolCalls: [] },
  });
  return Object.assign({ agent, generation, step, inference }, overrides);
}

function play(target, spans) {
  for (const s of [spans.agent, spans.generation, spans.step, spans.inference]) target.exportTracingEvent(started(s));
  for (const s of [spans.inference, spans.step, spans.generation, spans.agent]) target.exportTracingEvent(ended(s));
}

test('an agent run is `invoke_agent`, and its model call one `chat` span under it: the generation and the step are not spans', () => {
  const { exporter: target, spans } = exporter();
  play(target, run());
  assert.deepEqual(spans.map((s) => s.name), ['invoke_agent helper', 'chat gpt-4o-mini']);
  const [agent, chat] = spans;
  assert.equal(agent.attributes['gen_ai.operation.name'], 'invoke_agent');
  assert.equal(agent.attributes['gen_ai.agent.name'], 'helper');
  assert.equal(chat.kind, CLIENT);
  assert.equal(chat.attributes['gen_ai.operation.name'], 'chat');
  assert.equal(chat.attributes['gen_ai.provider.name'], 'openai');
  assert.equal(chat.attributes['gen_ai.request.model'], 'gpt-4o-mini');
  assert.equal(chat.attributes['gen_ai.response.model'], 'gpt-4o-mini-2026');
  assert.equal(chat.attributes['gen_ai.usage.input_tokens'], 7);
  assert.equal(chat.attributes['gen_ai.usage.output_tokens'], 5);
  assert.deepEqual(chat.attributes['gen_ai.response.finish_reasons'], ['stop']);
  assert.equal(chat.ended && agent.ended, true);
  // the chat span hangs under the agent span, through the two spans that are not exported
  assert.equal(chat.parent.span, agent);
});

test('the messages are on the model span, as parts of the GenAI conventions', () => {
  const { exporter: target, spans } = exporter();
  play(target, run());
  const input = JSON.parse(spans[1].attributes['gen_ai.input.messages']);
  assert.deepEqual(input, [
    { role: 'system', parts: [{ type: 'text', content: 'be brief' }] },
    { role: 'user', parts: [{ type: 'text', content: 'hi there' }] },
  ]);
  assert.deepEqual(JSON.parse(spans[1].attributes['gen_ai.output.messages']), [
    { role: 'assistant', parts: [{ type: 'text', content: 'Hello from the stub.' }], finish_reason: 'stop' },
  ]);
});

test('with content off, no message reaches a span', () => {
  const { exporter: target, spans } = exporter(false);
  play(target, run());
  const names = spans.flatMap((s) => Object.keys(s.attributes));
  assert.equal(names.some((name) => name.indexOf('messages') >= 0), false);
});

test('times are the span\'s own, so that a span sent late is not a span of the moment it was sent', () => {
  const { exporter: target, spans } = exporter();
  play(target, run());
  assert.equal(spans[1].startTime.toISOString(), '2026-11-26T10:00:00.000Z');
  assert.equal(spans[1].endTime.toISOString(), '2026-11-26T10:00:01.000Z');
});

test('a tool call is `execute_tool`, with arguments and result, and an error is a type, never a message', () => {
  const { exporter: target, spans } = exporter();
  const agent = span('agent1', 'agent_run', undefined, { entityName: 'helper' });
  const ok = span('t1', 'tool_call', 'agent1', { entityName: 'lookup', entityId: 'lookup', attributes: { toolCallId: 'call_1' }, input: { q: 'Paris' }, output: 'found' });
  const bad = span('t2', 'tool_call', 'agent1', { entityName: 'boom', errorInfo: { id: 'TOOL_FAILED', message: 'secret-token-123' } });
  target.exportTracingEvent(started(agent));
  for (const tool of [ok, bad]) {
    target.exportTracingEvent(started(tool));
    target.exportTracingEvent(ended(tool));
  }
  target.exportTracingEvent(ended(agent));
  const [, lookup, boom] = spans;
  assert.equal(lookup.name, 'execute_tool lookup');
  assert.equal(lookup.attributes['gen_ai.tool.name'], 'lookup');
  assert.equal(lookup.attributes['gen_ai.tool.call.id'], 'call_1');
  assert.equal(lookup.attributes['gen_ai.tool.call.arguments'], '{"q":"Paris"}');
  assert.equal(lookup.attributes['gen_ai.tool.call.result'], '"found"');
  assert.equal(boom.attributes['error.type'], 'TOOL_FAILED');
  assert.equal(boom.status.code, 2);
  assert.equal(JSON.stringify(spans.map((s) => s.attributes)).includes('secret-token-123'), false);
});

test('a workflow run is `invoke_workflow`', () => {
  const { exporter: target, spans } = exporter();
  const workflow = span('w1', 'workflow_run', undefined, { entityName: 'triage' });
  target.exportTracingEvent(started(workflow));
  target.exportTracingEvent(ended(workflow));
  assert.equal(spans[0].name, 'invoke_workflow triage');
  assert.equal(spans[0].attributes['gen_ai.workflow.name'], 'triage');
});

test('a root span joins the span that is active in the application when it starts', () => {
  const { exporter: target, spans, api } = exporter();
  const request = { id: 'request' };
  api.context.with(request, () => target.exportTracingEvent(started(span('agent1', 'agent_run', undefined, { entityName: 'helper' }))));
  assert.equal(spans[0].parent, request);
});

test('an inference without its answer waits for the step that has it', () => {
  const { exporter: target, spans } = exporter();
  const parts = run();
  delete parts.inference.output;
  for (const s of [parts.agent, parts.generation, parts.step, parts.inference]) target.exportTracingEvent(started(s));
  target.exportTracingEvent(ended(parts.inference));
  assert.equal(spans[1].ended, false);
  target.exportTracingEvent(ended(parts.step));
  assert.equal(spans[1].ended, true);
  assert.equal(JSON.parse(spans[1].attributes['gen_ai.output.messages'])[0].parts[0].content, 'Hello from the stub.');
});

test('flush and shutdown end what is waiting', async () => {
  const { exporter: target, spans } = exporter();
  const parts = run();
  delete parts.inference.output;
  for (const s of [parts.agent, parts.generation, parts.step, parts.inference]) target.exportTracingEvent(started(s));
  target.exportTracingEvent(ended(parts.inference));
  await target.shutdown();
  assert.equal(spans[1].ended, true);
});

test('events of no span, and a tracer that throws, are no reason to throw', async () => {
  const { exporter: target } = exporter();
  for (const event of [undefined, null, {}, { type: 'span_started' }, { type: 'span_started', exportedSpan: 7 }, { type: 'span_ended', exportedSpan: { type: 'tool_call' } }, started(span('x', 'agent_run', undefined, { startTime: 'not a time' }))]) {
    await target.exportTracingEvent(event);
  }
  const broken = new mastra.ImpactMastraExporter({ api: fakeApi().api, tracer: { startSpan() { throw new Error('no tracer'); } }, contentOn: () => true });
  await broken.exportTracingEvent(started(span('x', 'agent_run')));
  await broken.exportTracingEvent(ended(span('x', 'agent_run')));
});

test('the exporter is registered with each instance of the application\'s Observability, once, after Mastra has set it up', () => {
  const { api, tracer } = fakeApi();
  const registered = [];
  const order = [];
  class Observability {
    constructor() {
      this.instances = new Map([
        ['default', { registerExporter: (x) => registered.push(['default', x]) }],
        ['other', { registerExporter: (x) => registered.push(['other', x]) }],
        ['old', {}],
      ]);
    }
    setMastraContext() {
      order.push('mastra');
      return 'set';
    }
    listInstances() {
      return this.instances;
    }
  }
  assert.equal(mastra.patch({ Observability }, { api, tracer, contentOn: () => true }), true);
  assert.equal(new Observability().setMastraContext({ mastra: {} }), 'set');
  assert.deepEqual(registered.map((r) => r[0]), ['default', 'other']);
  assert.equal(registered[0][1], registered[1][1]);
  assert.equal(registered[0][1].name, 'impact-ai');
  assert.equal(mastra.patch({ Observability }, { api, tracer, contentOn: () => true }), false); // once per module
  assert.equal(mastra.patch({}, {}), false);
});

test('an Observability that has no list of instances, or an instance that throws on registering, is left as it is', () => {
  const { api, tracer } = fakeApi();
  class Plain {
    setMastraContext() {
      return 1;
    }
  }
  class Throwing {
    setMastraContext() {
      return 2;
    }
    listInstances() {
      return new Map([['a', { registerExporter() { throw new Error('refused'); } }]]);
    }
  }
  mastra.patch({ Observability: Plain }, { api, tracer, contentOn: () => true });
  mastra.patch({ Observability: Throwing }, { api, tracer, contentOn: () => true });
  assert.equal(new Plain().setMastraContext(), 1);
  assert.equal(new Throwing().setMastraContext(), 2);
});
