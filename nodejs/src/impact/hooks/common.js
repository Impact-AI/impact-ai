// SPDX-License-Identifier: Apache-2.0
'use strict';

// What the kit's own hooks (genai.js, mistral.js) share: a model-call span in the OpenTelemetry GenAI conventions, the
// attributes Anthropic's own SDK spans carry (provider, model, tokens, finish reasons, and the messages as JSON on the span),
// and the rule that a hook never throws into the application.
//
// A hook wraps one method of a library. The span is a child of the active span (the request, or the agent step that made
// the call), ends when the call does (for a stream, when the stream is read to its end, fails or is closed), and records the
// error type, never its message.

const MAX_CONTENT = 32 * 1024;

/** A JSON text no longer than the limit of a span attribute; a longer one is cut and says so. */
function jsonText(value) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch (error) {
    return undefined;
  }
  if (text === undefined) return undefined;
  return text.length <= MAX_CONTENT ? text : text.slice(0, MAX_CONTENT) + '...[truncated]';
}

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Set the attributes whose value is not undefined; nothing here throws. */
function setAttributes(span, attributes) {
  for (const name of Object.keys(attributes)) {
    const value = attributes[name];
    if (value === undefined || value === null) continue;
    try {
      span.setAttribute(name, value);
    } catch (error) {
      // an attribute the span refuses is no reason to fail a model call
    }
  }
}

/** The error type of a failure, as a name: never the message, which may hold a credential or a prompt. */
function errorType(error) {
  const name = error && (error.name || (error.constructor && error.constructor.name));
  return typeof name === 'string' && name ? name : 'Error';
}

/** Run fn, and report a failure of the hook's own to nobody: the application's call goes on as it would without it. */
function quietly(fn) {
  try {
    return fn();
  } catch (error) {
    return undefined;
  }
}

/**
 * Wrap `original` so that a call is a span.
 *
 * start(args, self)             -> { name, attributes } of the span, before the call
 * finish(span, result, args)   -> called with the call's result for a call that is not a stream
 * stream: when set, a result that is an async iterable is wrapped instead: stream.begin(args) makes the accumulator,
 *   accumulator.add(chunk) reads each chunk and accumulator.end(span) writes what the whole stream said.
 */
function traced(api, tracer, original, options) {
  return function impactTraced(...args) {
    let span;
    let context = api.context.active();
    try {
      const started = options.start(args, this);
      span = tracer.startSpan(started.name, { kind: api.SpanKind.CLIENT }, context);
      setAttributes(span, started.attributes);
      context = api.trace.setSpan(context, span);
    } catch (error) {
      span = undefined;
    }
    if (!span) return original.apply(this, args);

    const fail = (error) => {
      quietly(() => {
        span.setAttribute('error.type', errorType(error));
        span.setStatus({ code: api.SpanStatusCode.ERROR });
        span.end();
      });
    };
    let result;
    try {
      result = api.context.with(context, () => original.apply(this, args));
    } catch (error) {
      fail(error);
      throw error;
    }
    if (!result || typeof result.then !== 'function') {
      quietly(() => {
        options.finish(span, result, args);
        span.end();
      });
      return result;
    }
    return result.then(
      (value) => {
        if (options.stream && value && typeof value[Symbol.asyncIterator] === 'function') {
          return wrapStream(api, context, span, value, options.stream.begin(args), fail);
        }
        quietly(() => {
          options.finish(span, value, args);
          span.end();
        });
        return value;
      },
      (error) => {
        fail(error);
        throw error;
      }
    );
  };
}

/** An async iterable that reads like the stream it wraps, and ends the span when the stream does. */
function wrapStream(api, context, span, stream, accumulator, fail) {
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    quietly(() => {
      accumulator.end(span);
      span.end();
    });
  };
  const iterator = stream[Symbol.asyncIterator]();
  const wrapped = {
    next(...values) {
      return api.context.with(context, () => iterator.next(...values)).then(
        (step) => {
          if (step.done) finish();
          else quietly(() => accumulator.add(step.value));
          return step;
        },
        (error) => {
          if (!ended) {
            ended = true;
            fail(error);
          }
          throw error;
        }
      );
    },
    return(...values) {
      finish();
      return typeof iterator.return === 'function' ? iterator.return(...values) : Promise.resolve({ done: true, value: undefined });
    },
    throw(...values) {
      if (!ended) {
        ended = true;
        fail(values[0]);
      }
      return typeof iterator.throw === 'function' ? iterator.throw(...values) : Promise.reject(values[0]);
    },
    [Symbol.asyncIterator]() {
      return wrapped;
    },
  };
  // the stream's own helpers (a Mistral EventStream has none, a Gemini generator has `next` only) stay where they were
  return new Proxy(stream, {
    get(target, property) {
      if (property === 'next' || property === 'return' || property === 'throw' || property === Symbol.asyncIterator) {
        return wrapped[property];
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** Wrap prototype[name] once; a second call (a second copy of the library, a second hook) leaves it as it is. */
function wrapMethod(object, name, make) {
  const original = object && object[name];
  if (typeof original !== 'function' || original.__impactWrapped) return false;
  const wrapper = make(original);
  Object.defineProperty(wrapper, '__impactWrapped', { value: true });
  object[name] = wrapper;
  return true;
}

module.exports = { MAX_CONTENT, jsonText, number, setAttributes, errorType, quietly, traced, wrapMethod };
