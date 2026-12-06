// SPDX-License-Identifier: Apache-2.0
'use strict';

// Mastra (@mastra/core) traces itself with its own observability system, not with OpenTelemetry's API: an application
// configures `new Observability({ configs })` (from @mastra/observability) and gives it exporters, and each agent run, tool
// call, model call and workflow run is a span of Mastra's own model that every exporter of the configuration receives.
// Mastra's documented routes to OpenTelemetry are two exporters an application puts in that configuration itself
// (@mastra/otel-exporter, which takes a span exporter of its own, and @mastra/otel-bridge); there is no switch, environment
// variable or default that turns either on.
//
// What this image does without a line of the application's code is the one extension point Mastra documents for a running
// instance: `registerExporter(exporter)` of an observability instance, "register an additional exporter at runtime". When
// the application builds its Mastra instance, `Observability.setMastraContext` runs (Mastra's own call, public), and the
// exporter below is registered with each instance the application configured. It turns the spans Mastra makes into
// OpenTelemetry spans in the GenAI conventions, on this image's tracer provider:
//
//   agent_run        `invoke_agent <name>`      (gen_ai.operation.name invoke_agent)
//   model_inference  `chat <model>`             the model call, with provider, models, tokens, finish reason and, where the
//                                               workload wants content, the messages: the innermost model span, as a call is
//                                               counted once (the agent, the generation and the step above it are not model
//                                               calls of their own)
//   tool_call        `execute_tool <name>`      (an MCP tool of Mastra's client too)
//   workflow_run     `invoke_workflow <name>`   and each of its steps
//
// Mastra's other spans (a model generation, its steps and chunks, processors, internal steps) carry no more than these and are
// not exported; their children hang under the nearest span that is. An application that configured no observability makes
// no spans that Mastra could hand over, and this image does not turn it on.
//
// Nothing here throws into the application: Mastra calls an exporter inside its own error handling, and each handler also
// catches what it cannot do.

const common = require('./common');

const OPERATIONS = {
  agent_run: 'invoke_agent',
  model_inference: 'chat',
  tool_call: 'execute_tool',
  mcp_tool_call: 'execute_tool',
  workflow_run: 'invoke_workflow',
  workflow_step: 'invoke_workflow_step',
};
const PENDING_MS = 5000;
const WORD = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

function text(value) {
  return typeof value === 'string' && value ? value : undefined;
}

function time(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** The type of a failure of a Mastra span as a word, never the message. */
function failureType(span) {
  const info = span.errorInfo;
  const word = info && typeof info === 'object' ? info.id || info.name || info.category : undefined;
  return typeof word === 'string' && WORD.test(word) ? word : 'error';
}

function failed(span) {
  return Boolean(span.errorInfo) || span.outcome === 'error';
}

/** A message part of Mastra's (the AI SDK's) as a part of the GenAI conventions. */
function part(value) {
  if (typeof value === 'string') return { type: 'text', content: value };
  if (!value || typeof value !== 'object') return { type: 'unknown' };
  if (value.type === 'text') return { type: 'text', content: value.text };
  if (value.type === 'tool-call') {
    return { type: 'tool_call', id: value.toolCallId, name: value.toolName, arguments: value.args !== undefined ? value.args : value.input };
  }
  if (value.type === 'tool-result') {
    return { type: 'tool_call_response', id: value.toolCallId, response: value.result !== undefined ? value.result : value.output };
  }
  return { type: String(value.type || 'unknown') };
}

function messages(list) {
  if (!Array.isArray(list)) return undefined;
  return list.map((message) => {
    const content = message && message.content;
    return {
      role: message && message.role,
      parts: Array.isArray(content) ? content.map(part) : content === undefined ? [] : [part(content)],
    };
  });
}

/** The answer of a model call, `{text, toolCalls}`, as one assistant message. */
function answer(output, finish) {
  if (!output || typeof output !== 'object') return undefined;
  const parts = [];
  if (text(output.text)) parts.push({ type: 'text', content: output.text });
  for (const call of Array.isArray(output.toolCalls) ? output.toolCalls : []) {
    parts.push({ type: 'tool_call', id: call.toolCallId, name: call.toolName, arguments: call.args !== undefined ? call.args : call.input });
  }
  return [{ role: 'assistant', parts, finish_reason: finish }];
}

class ImpactMastraExporter {
  /** context: { api, tracer, contentOn }. */
  constructor(context) {
    this.name = 'impact-ai';
    this.context = context;
    this.open = new Map(); // Mastra span id -> { span, context } of the OpenTelemetry span
    this.parents = new Map(); // Mastra span id -> parent id, of a span that is not exported
    this.pending = new Map(); // model step id -> model calls whose answer the step has
  }

  onTracingEvent(event) {
    return this.exportTracingEvent(event);
  }

  exportTracingEvent(event) {
    common.quietly(() => this.handle(event));
    return Promise.resolve();
  }

  flush() {
    common.quietly(() => this.finishPending());
    return Promise.resolve();
  }

  shutdown() {
    return this.flush();
  }

  handle(event) {
    const span = event && event.exportedSpan;
    if (!span || typeof span !== 'object' || typeof span.id !== 'string') return;
    if (event.type === 'span_started') this.start(span);
    else if (event.type === 'span_ended') this.end(span);
  }

  /** The nearest ancestor of a Mastra span that has an OpenTelemetry span, as a context; the active one when there is none. */
  parentContext(span) {
    const { api } = this.context;
    let id = span.parentSpanId;
    for (let hops = 0; id && hops < 64; hops += 1) {
      const entry = this.open.get(id);
      if (entry) return entry.context;
      id = this.parents.get(id);
    }
    return api.context.active();
  }

  start(span) {
    if (!Object.prototype.hasOwnProperty.call(OPERATIONS, span.type)) {
      if (span.parentSpanId) this.parents.set(span.id, span.parentSpanId);
      return;
    }
    if (this.open.has(span.id)) return;
    const { api, tracer } = this.context;
    const operation = OPERATIONS[span.type];
    const name = text(span.entityName) || text(span.entityId) || '';
    // a model call is a client span; the rest keep OpenTelemetry's default kind
    const options = span.type === 'model_inference' ? { kind: api.SpanKind.CLIENT } : {};
    const startTime = time(span.startTime);
    if (startTime) options.startTime = startTime;
    const parent = this.parentContext(span);
    const model = text(span.attributes && span.attributes.model);
    const otel = tracer.startSpan(span.type === 'model_inference' ? 'chat' + (model ? ' ' + model : '') : operation + (name ? ' ' + name : ''), options, parent);
    this.open.set(span.id, { span: otel, context: api.trace.setSpan(parent, otel) });
  }

  end(span) {
    const { api } = this.context;
    this.parents.delete(span.id);
    if (span.type === 'model_step') this.settleStep(span);
    if (!Object.prototype.hasOwnProperty.call(OPERATIONS, span.type)) return;
    if (!this.open.has(span.id)) this.start(span); // a span that arrives complete (no start event came first)
    const entry = this.open.get(span.id);
    if (!entry) return;
    this.open.delete(span.id);
    const attributes = this.attributes(span);
    common.setAttributes(entry.span, attributes);
    if (span.type === 'model_inference' && !this.hasAnswer(span)) {
      // Mastra's streaming paths may leave the answer off the inference span and put it on the step; the span waits for it.
      this.hold(span, entry);
      return;
    }
    this.finish(span, entry);
  }

  hasAnswer(span) {
    return !this.context.contentOn() || Boolean(span.output && typeof span.output === 'object');
  }

  finish(span, entry, step) {
    common.quietly(() => {
      const { api, contentOn } = this.context;
      if (step && contentOn()) {
        common.setAttributes(entry.span, { 'gen_ai.output.messages': common.jsonText(answer(step.output, step.attributes && step.attributes.finishReason)) });
      }
      if (failed(span)) {
        entry.span.setAttribute('error.type', failureType(span));
        entry.span.setStatus({ code: api.SpanStatusCode.ERROR });
      }
    });
    common.quietly(() => entry.span.end(time(span.endTime)));
  }

  hold(span, entry) {
    const step = span.parentSpanId;
    if (!step) return this.finish(span, entry);
    const list = this.pending.get(step) || [];
    list.push({ span, entry });
    this.pending.set(step, list);
    const timer = setTimeout(() => common.quietly(() => this.release(step, null)), PENDING_MS);
    if (timer.unref) timer.unref();
  }

  settleStep(step) {
    this.release(step.id, step);
  }

  release(stepId, step) {
    const list = this.pending.get(stepId);
    if (!list) return;
    this.pending.delete(stepId);
    for (const held of list) this.finish(held.span, held.entry, step || undefined);
  }

  finishPending() {
    for (const id of Array.from(this.pending.keys())) this.release(id, null);
  }

  attributes(span) {
    const { contentOn } = this.context;
    const given = (span.attributes && typeof span.attributes === 'object' && span.attributes) || {};
    const name = text(span.entityName) || text(span.entityId);
    const out = { 'gen_ai.operation.name': OPERATIONS[span.type] };
    if (span.type === 'agent_run') {
      out['gen_ai.agent.name'] = name;
      out['gen_ai.agent.id'] = text(span.entityId);
      out['gen_ai.provider.name'] = text(given.provider);
      out['gen_ai.request.model'] = text(given.model);
    } else if (span.type === 'model_inference') {
      const usage = (given.usage && typeof given.usage === 'object' && given.usage) || {};
      out['gen_ai.provider.name'] = text(given.provider);
      out['gen_ai.request.model'] = text(given.model);
      out['gen_ai.response.model'] = text(given.responseModel);
      out['gen_ai.usage.input_tokens'] = common.number(usage.inputTokens);
      out['gen_ai.usage.output_tokens'] = common.number(usage.outputTokens);
      if (text(given.finishReason)) out['gen_ai.response.finish_reasons'] = [given.finishReason];
      if (contentOn()) {
        out['gen_ai.input.messages'] = common.jsonText(messages(span.input));
        if (span.output && typeof span.output === 'object') {
          out['gen_ai.output.messages'] = common.jsonText(answer(span.output, given.finishReason));
        }
      }
    } else if (span.type === 'tool_call' || span.type === 'mcp_tool_call') {
      out['gen_ai.tool.name'] = name;
      out['gen_ai.tool.call.id'] = text(given.toolCallId);
      if (contentOn()) {
        out['gen_ai.tool.call.arguments'] = common.jsonText(span.input);
        out['gen_ai.tool.call.result'] = common.jsonText(span.output);
      }
    } else {
      out['gen_ai.workflow.name'] = name;
    }
    return out;
  }
}

/**
 * Register the exporter with every observability instance of an `Observability` the application builds. Wraps
 * `Observability.prototype.setMastraContext` once; context: { api, tracer, contentOn }.
 */
function patch(moduleExports, context) {
  const Observability = moduleExports && moduleExports.Observability;
  if (!Observability || !Observability.prototype) return false;
  const exporter = new ImpactMastraExporter(context);
  return common.wrapMethod(Observability.prototype, 'setMastraContext', (original) =>
    function impactSetMastraContext(...args) {
      const result = original.apply(this, args);
      common.quietly(() => {
        const instances = typeof this.listInstances === 'function' ? this.listInstances() : null;
        if (!instances) return;
        for (const instance of instances.values()) {
          if (instance && typeof instance.registerExporter === 'function') instance.registerExporter(exporter);
        }
      });
      return result;
    }
  );
}

module.exports = { patch, ImpactMastraExporter, OPERATIONS };
