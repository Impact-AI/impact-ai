// SPDX-License-Identifier: Apache-2.0
'use strict';

// A model call counts once, as its innermost span: the provider's span ends below the framework's span for the same call
// (LangChain.js, the OpenAI Agents SDK), whichever span the application's code had active when it made the call.

const test = require('node:test');
const assert = require('node:assert/strict');
const { trace, ROOT_CONTEXT } = require('@opentelemetry/api');
const { TracerProvider, SimpleSpanProcessor, InMemorySpanExporter } = require('@opentelemetry/sdk-trace');
const { ModelCallNesting } = require('../../src/impact/nesting');

const LANGCHAIN = '@arizeai/openinference-instrumentation-langchain';

function traced() {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new ModelCallNesting(), new SimpleSpanProcessor({ exporter })] });
  // the application's request: the span both the framework's and the provider's spans start below
  const request = provider.getTracer('http').startSpan('POST');
  return {
    exporter,
    framework: provider.getTracer(LANGCHAIN),
    provider: provider.getTracer('@arizeai/openinference-instrumentation-openai'),
    inRequest: trace.setSpan(ROOT_CONTEXT, request),
    requestId: request.spanContext().spanId,
  };
}

function model(tracer, name, parentContext) {
  const span = tracer.startSpan(name, {}, parentContext);
  span.setAttribute('openinference.span.kind', 'LLM');
  return span;
}

const parentOf = (span) => span.parentSpanContext && span.parentSpanContext.spanId;
const named = (exporter, name) => exporter.getFinishedSpans().filter((span) => span.name === name);

test('a provider span that ends while the framework span of the call is open becomes its child', () => {
  const { exporter, framework, provider, inRequest } = traced();
  const chat = model(framework, 'ChatOpenAI', inRequest);
  model(provider, 'OpenAI Chat Completions', inRequest).end();
  chat.end();
  assert.equal(parentOf(named(exporter, 'OpenAI Chat Completions')[0]), chat.spanContext().spanId);
});

test('parallel calls are paired one to one, in the order they began', () => {
  const { exporter, framework, provider, inRequest } = traced();
  const first = model(framework, 'ChatOpenAI', inRequest);
  const second = model(framework, 'ChatOpenAI', inRequest);
  const a = model(provider, 'OpenAI Chat Completions', inRequest);
  const b = model(provider, 'OpenAI Chat Completions', inRequest);
  a.end();
  b.end();
  first.end();
  second.end();
  const parents = named(exporter, 'OpenAI Chat Completions').map(parentOf).sort();
  assert.deepEqual(parents, [first.spanContext().spanId, second.spanContext().spanId].sort());
});

test('a framework span that is not a model call takes no child', () => {
  const { exporter, framework, provider, inRequest, requestId } = traced();
  const chain = framework.startSpan('RunnableSequence', {}, inRequest);
  chain.setAttribute('openinference.span.kind', 'CHAIN');
  model(provider, 'OpenAI Chat Completions', inRequest).end();
  chain.end();
  assert.equal(parentOf(named(exporter, 'OpenAI Chat Completions')[0]), requestId);
});

test('a provider span after the framework span has ended is left where it was made', () => {
  const { exporter, framework, provider, inRequest, requestId } = traced();
  model(framework, 'ChatOpenAI', inRequest).end();
  model(provider, 'OpenAI Chat Completions', inRequest).end();
  assert.equal(parentOf(named(exporter, 'OpenAI Chat Completions')[0]), requestId);
});

test('a provider span already below the framework span is not moved, and it is not paired again', () => {
  const { exporter, framework, provider, inRequest } = traced();
  const chat = model(framework, 'ChatOpenAI', inRequest);
  const below = trace.setSpan(inRequest, chat);
  model(provider, 'OpenAI Chat Completions', below).end();
  chat.end();
  assert.equal(parentOf(named(exporter, 'OpenAI Chat Completions')[0]), chat.spanContext().spanId);
});

test('a span of another trace is not paired', () => {
  const { exporter, framework, provider, inRequest } = traced();
  const chat = model(framework, 'ChatOpenAI', inRequest);
  model(provider, 'OpenAI Chat Completions', ROOT_CONTEXT).end();
  chat.end();
  assert.equal(parentOf(named(exporter, 'OpenAI Chat Completions')[0]), undefined);
});

test('it never throws into the application', () => {
  const nesting = new ModelCallNesting();
  assert.doesNotThrow(() => nesting.onStart({}));
  assert.doesNotThrow(() => nesting.onEnd({}));
});
