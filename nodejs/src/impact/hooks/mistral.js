// SPDX-License-Identifier: Apache-2.0
'use strict';

// A model-call span for Mistral's `@mistralai/mistralai` (chat completions, streaming included), which no upstream package
// traces on Node.js. The SDK's `chat` is a getter of the client that makes its Chat object on first use, so the getter is
// wrapped to patch that object's class once; `complete` and `stream` of the class are the two model calls.

const common = require('./common');

const PROVIDER = 'mistral_ai';

function textOf(content) {
  if (typeof content === 'string') return [{ type: 'text', content }];
  if (Array.isArray(content)) {
    return content.map((chunk) =>
      chunk && chunk.type === 'text' ? { type: 'text', content: chunk.text } : { type: (chunk && chunk.type) || 'unknown' }
    );
  }
  return [];
}

function messageOf(message) {
  const out = { role: message && message.role, parts: textOf(message && message.content) };
  const calls = (message && (message.toolCalls || message.tool_calls)) || [];
  for (const call of calls) {
    out.parts.push({ type: 'tool_call', id: call.id, name: call.function && call.function.name, arguments: call.function && call.function.arguments });
  }
  if (message && (message.toolCallId || message.tool_call_id)) {
    out.parts = [{ type: 'tool_call_response', id: message.toolCallId || message.tool_call_id, response: message.content }];
  }
  return out;
}

function requestAttributes(request, contentOn) {
  const body = request || {};
  const attributes = {
    'gen_ai.operation.name': 'chat',
    'gen_ai.provider.name': PROVIDER,
    'gen_ai.request.model': typeof body.model === 'string' ? body.model : undefined,
    'gen_ai.request.temperature': common.number(body.temperature),
    'gen_ai.request.top_p': common.number(body.topP),
    'gen_ai.request.max_tokens': common.number(body.maxTokens),
    'gen_ai.request.seed': common.number(body.randomSeed),
  };
  if (contentOn) {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    attributes['gen_ai.input.messages'] = common.jsonText(messages.filter((m) => m && m.role !== 'system').map(messageOf));
    const system = messages.filter((m) => m && m.role === 'system').flatMap((m) => textOf(m.content));
    if (system.length) attributes['gen_ai.system_instructions'] = common.jsonText(system);
  }
  return attributes;
}

function choiceMessage(choice, delta) {
  const message = (choice && (delta ? choice.delta : choice.message)) || {};
  const out = messageOf(Object.assign({ role: 'assistant' }, message));
  out.role = 'assistant';
  out.finish_reason = choice && choice.finishReason;
  return out;
}

function responseAttributes(response, contentOn) {
  if (!response || typeof response !== 'object') return {};
  const usage = response.usage || {};
  const choices = Array.isArray(response.choices) ? response.choices : [];
  const attributes = {
    'gen_ai.response.model': typeof response.model === 'string' ? response.model : undefined,
    'gen_ai.response.id': typeof response.id === 'string' ? response.id : undefined,
    'gen_ai.usage.input_tokens': common.number(usage.promptTokens),
    'gen_ai.usage.output_tokens': common.number(usage.completionTokens),
  };
  const reasons = choices.map((choice) => choice && choice.finishReason).filter((reason) => typeof reason === 'string');
  if (reasons.length) attributes['gen_ai.response.finish_reasons'] = reasons;
  if (contentOn) attributes['gen_ai.output.messages'] = common.jsonText(choices.map((choice) => choiceMessage(choice, false)));
  return attributes;
}

/** What a stream said: each event holds a chunk in `data`; the text deltas are joined, and the last usage is kept. */
function streamAccumulator(contentOn) {
  const choices = [];
  let usage;
  let model;
  let id;
  return {
    add(event) {
      const chunk = event && (event.data || event);
      if (!chunk || typeof chunk !== 'object') return;
      if (chunk.usage) usage = chunk.usage;
      if (chunk.model) model = chunk.model;
      if (chunk.id) id = chunk.id;
      (chunk.choices || []).forEach((choice, index) => {
        const into = (choices[index] = choices[index] || { message: { content: '' }, finishReason: undefined });
        if (choice.finishReason) into.finishReason = choice.finishReason;
        const delta = (choice.delta && choice.delta.content) || '';
        if (typeof delta === 'string') into.message.content += delta;
      });
    },
    end(span) {
      common.setAttributes(span, responseAttributes({ usage, model, id, choices }, contentOn));
    },
  };
}

function patchChat(Chat, context) {
  const { api, tracer } = context;
  const contentOn = () => context.contentOn();
  let patched = false;
  patched = common.wrapMethod(Chat, 'complete', (original) =>
    common.traced(api, tracer, original, {
      start(args) {
        const attributes = requestAttributes(args[0], contentOn());
        return { name: 'chat ' + (attributes['gen_ai.request.model'] || ''), attributes };
      },
      finish(span, response) {
        common.setAttributes(span, responseAttributes(response, contentOn()));
      },
    })
  ) || patched;
  patched = common.wrapMethod(Chat, 'stream', (original) =>
    common.traced(api, tracer, original, {
      start(args) {
        const attributes = requestAttributes(args[0], contentOn());
        return { name: 'chat ' + (attributes['gen_ai.request.model'] || ''), attributes };
      },
      finish() {},
      stream: { begin: () => streamAccumulator(contentOn()) },
    })
  ) || patched;
  return patched;
}

/**
 * Patch the class of `client.chat` the first time any client makes one.
 * moduleExports: the exports of `@mistralai/mistralai`; context: { api, tracer, contentOn }.
 */
function patch(moduleExports, context) {
  const Mistral = moduleExports && moduleExports.Mistral;
  if (!Mistral || !Mistral.prototype) return false;
  const descriptor = Object.getOwnPropertyDescriptor(Mistral.prototype, 'chat');
  if (!descriptor || typeof descriptor.get !== 'function' || descriptor.get.__impactWrapped) return false;
  const getter = function chat() {
    const object = descriptor.get.call(this);
    common.quietly(() => patchChat(Object.getPrototypeOf(object), context));
    return object;
  };
  Object.defineProperty(getter, '__impactWrapped', { value: true });
  Object.defineProperty(Mistral.prototype, 'chat', { configurable: true, enumerable: descriptor.enumerable, get: getter });
  return true;
}

module.exports = { patch, patchChat, responseAttributes, PROVIDER };
