// SPDX-License-Identifier: Apache-2.0
'use strict';

// A model-call span for Google's `@google/genai` (the Gemini API and Vertex AI mode), which no upstream package traces on
// Node.js. The SDK's `generateContent` and `generateContentStream` are fields of each `Models` object, made in its
// constructor; both end in one call of the class's own `generateContentInternal` or `generateContentStreamInternal` for
// every request to the model (a tool-calling loop makes several), so those two methods are wrapped: one span per model
// call, in the GenAI conventions Anthropic's own spans use.

const common = require('./common');

const PROVIDER_GEMINI = 'gcp.gemini';
const PROVIDER_VERTEX = 'gcp.vertex_ai';

function isVertex(models) {
  try {
    return Boolean(models && models.apiClient && typeof models.apiClient.isVertexAI === 'function' && models.apiClient.isVertexAI());
  } catch (error) {
    return false;
  }
}

function modelName(model) {
  return typeof model === 'string' ? model.replace(/^(models|publishers\/[^/]+\/models)\//, '') : undefined;
}

function partOf(part) {
  if (part === null || typeof part !== 'object') return { type: 'text', content: String(part) };
  if (typeof part.text === 'string') return { type: 'text', content: part.text };
  if (part.functionCall) return { type: 'tool_call', id: part.functionCall.id, name: part.functionCall.name, arguments: part.functionCall.args };
  if (part.functionResponse) {
    return { type: 'tool_call_response', id: part.functionResponse.id, response: part.functionResponse.response };
  }
  if (part.inlineData || part.fileData) return { type: 'blob', mime_type: (part.inlineData || part.fileData).mimeType };
  return { type: 'unknown' };
}

function messageOf(content, fallbackRole) {
  if (typeof content === 'string') return { role: fallbackRole, parts: [{ type: 'text', content }] };
  if (content && Array.isArray(content.parts)) {
    return { role: content.role === 'model' ? 'assistant' : content.role || fallbackRole, parts: content.parts.map(partOf) };
  }
  return { role: fallbackRole, parts: [partOf(content)] };
}

/** `contents` of a request as GenAI input messages: a string, a Content, a Part, or a list of them. */
function inputMessages(contents) {
  if (contents === undefined || contents === null) return [];
  if (!Array.isArray(contents)) return [messageOf(contents, 'user')];
  const isParts = contents.length > 0 && contents.every((item) => item && typeof item === 'object' && !Array.isArray(item.parts) && item.role === undefined);
  if (isParts || contents.every((item) => typeof item === 'string')) {
    return [{ role: 'user', parts: contents.map(partOf) }];
  }
  return contents.map((item) => messageOf(item, 'user'));
}

function systemInstructions(instruction) {
  if (instruction === undefined || instruction === null) return undefined;
  const message = messageOf(instruction, 'system');
  return message.parts;
}

function requestAttributes(params, models, contentOn) {
  const config = (params && params.config) || {};
  const attributes = {
    'gen_ai.operation.name': 'generate_content',
    'gen_ai.provider.name': isVertex(models) ? PROVIDER_VERTEX : PROVIDER_GEMINI,
    'gen_ai.request.model': modelName(params && params.model),
    'gen_ai.request.temperature': common.number(config.temperature),
    'gen_ai.request.top_p': common.number(config.topP),
    'gen_ai.request.top_k': common.number(config.topK),
    'gen_ai.request.max_tokens': common.number(config.maxOutputTokens),
    'gen_ai.request.frequency_penalty': common.number(config.frequencyPenalty),
    'gen_ai.request.presence_penalty': common.number(config.presencePenalty),
    'gen_ai.request.seed': common.number(config.seed),
  };
  if (contentOn) {
    attributes['gen_ai.input.messages'] = common.jsonText(inputMessages(params && params.contents));
    attributes['gen_ai.system_instructions'] = common.jsonText(systemInstructions(config.systemInstruction));
  }
  return attributes;
}

function candidateMessage(candidate) {
  const parts = (candidate && candidate.content && candidate.content.parts) || [];
  return { role: 'assistant', parts: parts.map(partOf), finish_reason: candidate && candidate.finishReason };
}

function responseAttributes(response, contentOn) {
  if (!response || typeof response !== 'object') return {};
  const usage = response.usageMetadata || {};
  const candidates = Array.isArray(response.candidates) ? response.candidates : [];
  const attributes = {
    'gen_ai.response.model': typeof response.modelVersion === 'string' ? response.modelVersion : undefined,
    'gen_ai.response.id': typeof response.responseId === 'string' ? response.responseId : undefined,
    'gen_ai.usage.input_tokens': common.number(usage.promptTokenCount),
    'gen_ai.usage.output_tokens': common.number(usage.candidatesTokenCount),
  };
  const reasons = candidates.map((candidate) => candidate && candidate.finishReason).filter((reason) => typeof reason === 'string');
  if (reasons.length) attributes['gen_ai.response.finish_reasons'] = reasons.map((reason) => reason.toLowerCase());
  if (contentOn) attributes['gen_ai.output.messages'] = common.jsonText(candidates.map(candidateMessage));
  return attributes;
}

/** What a stream said, read chunk by chunk: the text parts joined, the last usage and the finish reason. */
function streamAccumulator(contentOn) {
  let usage;
  let modelVersion;
  let responseId;
  const candidates = [];
  return {
    add(chunk) {
      if (!chunk || typeof chunk !== 'object') return;
      if (chunk.usageMetadata) usage = chunk.usageMetadata;
      if (chunk.modelVersion) modelVersion = chunk.modelVersion;
      if (chunk.responseId) responseId = chunk.responseId;
      (chunk.candidates || []).forEach((candidate, index) => {
        const into = (candidates[index] = candidates[index] || { content: { parts: [] }, finishReason: undefined });
        if (candidate.finishReason) into.finishReason = candidate.finishReason;
        for (const part of (candidate.content && candidate.content.parts) || []) {
          const last = into.content.parts[into.content.parts.length - 1];
          if (typeof part.text === 'string' && last && typeof last.text === 'string' && Boolean(last.thought) === Boolean(part.thought)) {
            last.text += part.text;
          } else {
            into.content.parts.push(Object.assign({}, part));
          }
        }
      });
    },
    end(span) {
      common.setAttributes(span, responseAttributes({ usageMetadata: usage, modelVersion, responseId, candidates }, contentOn));
    },
  };
}

/**
 * Wrap the model-call methods of the `Models` class of the module.
 * moduleExports: the exports of `@google/genai`; context: { api, tracer, contentOn } (contentOn: () => boolean).
 */
function patch(moduleExports, context) {
  const Models = moduleExports && moduleExports.Models;
  if (!Models || !Models.prototype) return false;
  const { api, tracer } = context;
  const contentOn = () => context.contentOn();
  let patched = false;
  patched = common.wrapMethod(Models.prototype, 'generateContentInternal', (original) =>
    common.traced(api, tracer, original, {
      start(args, self) {
        const attributes = requestAttributes(args[0], self, contentOn());
        return { name: 'generate_content ' + (attributes['gen_ai.request.model'] || ''), attributes };
      },
      finish(span, response) {
        common.setAttributes(span, responseAttributes(response, contentOn()));
      },
    })
  ) || patched;
  patched = common.wrapMethod(Models.prototype, 'generateContentStreamInternal', (original) =>
    common.traced(api, tracer, original, {
      start(args, self) {
        const attributes = requestAttributes(args[0], self, contentOn());
        return { name: 'generate_content ' + (attributes['gen_ai.request.model'] || ''), attributes };
      },
      finish() {},
      stream: { begin: () => streamAccumulator(contentOn()) },
    })
  ) || patched;
  return patched;
}

module.exports = { patch, inputMessages, responseAttributes, PROVIDER_GEMINI, PROVIDER_VERTEX };
