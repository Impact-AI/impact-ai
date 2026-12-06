// SPDX-License-Identifier: Apache-2.0
'use strict';

// One model call is one span, the innermost: the provider SDK's span below the framework's span for the same call.
//
// LangChain.js and the OpenAI Agents SDK make a span of their own for each model call, and then the provider's client makes
// its call. The span of a LangChain run, and of an Agents SDK span, is never the active span of the application's code (the
// libraries keep their own run state; the OpenTelemetry context is not theirs to set), so the provider's span is made
// beside the framework's, not below it, and the call would be counted twice. This processor puts it below: when a model-call
// span of a provider ends while a framework's model-call span of the same trace is open and has no child yet, the provider's
// span becomes that span's child (before anything is exported). The framework's span began first (it is the run starting),
// so parallel calls are paired in the order they began.
//
// The kind of a span is set after the span starts, so it is read when the provider's span ends, not before.
// Nothing here reads or writes content, and nothing here may throw into the application.

const FRAMEWORK_SCOPES = [
  '@arizeai/openinference-instrumentation-langchain',
  '@arizeai/openinference-instrumentation-openai-agents',
];
const KIND = 'openinference.span.kind';
const MAX_OPEN = 2048;

function scopeName(span) {
  return (span.instrumentationScope && span.instrumentationScope.name) || (span.instrumentationLibrary && span.instrumentationLibrary.name) || '';
}

function isFramework(span) {
  const scope = scopeName(span);
  return FRAMEWORK_SCOPES.some((name) => scope.indexOf(name) === 0);
}

function isModelCall(span) {
  const attributes = span.attributes || {};
  return attributes[KIND] === 'LLM' || attributes['gen_ai.operation.name'] !== undefined;
}

class ModelCallNesting {
  constructor() {
    this.parents = new Map(); // span id -> parent span id, of the spans that are open
    this.frameworks = new Map(); // trace id -> open spans of the frameworks, oldest first
    this.taken = new Set(); // ids of framework spans that have a provider span below them
  }

  onStart(span) {
    try {
      if (this.parents.size >= MAX_OPEN) return;
      const context = span.spanContext();
      this.parents.set(context.spanId, span.parentSpanContext ? span.parentSpanContext.spanId : undefined);
      if (!isFramework(span)) return;
      const open = this.frameworks.get(context.traceId) || [];
      open.push(span);
      this.frameworks.set(context.traceId, open);
    } catch (error) {
      // called by the application's span start: nothing may reach it
    }
  }

  /** Whether `spanId` is `ancestor` or below it, among the spans that are open. */
  within(spanId, ancestor) {
    for (let step = 0; spanId && step < 64; step += 1) {
      if (spanId === ancestor) return true;
      spanId = this.parents.get(spanId);
    }
    return false;
  }

  onEnd(span) {
    try {
      const context = span.spanContext();
      const open = this.frameworks.get(context.traceId);
      if (open && !isFramework(span) && isModelCall(span)) this.nest(span, open);
      this.parents.delete(context.spanId);
      this.taken.delete(context.spanId);
      if (open && isFramework(span)) {
        const rest = open.filter((entry) => entry !== span);
        if (rest.length === 0) this.frameworks.delete(context.traceId);
        else this.frameworks.set(context.traceId, rest);
      }
    } catch (error) {
      // nothing may reach the application
    }
  }

  nest(span, open) {
    const parent = span.parentSpanContext ? span.parentSpanContext.spanId : undefined;
    for (const candidate of open) {
      const context = candidate.spanContext();
      if (this.taken.has(context.spanId) || !isModelCall(candidate) || this.within(parent, context.spanId)) continue;
      this.taken.add(context.spanId);
      span.parentSpanContext = context;
      return;
    }
  }

  forceFlush() {
    return Promise.resolve();
  }

  shutdown() {
    return Promise.resolve();
  }
}

module.exports = { ModelCallNesting, FRAMEWORK_SCOPES };
