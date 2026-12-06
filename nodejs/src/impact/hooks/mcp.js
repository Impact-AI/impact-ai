// SPDX-License-Identifier: Apache-2.0
'use strict';

// A span for the MCP server's handling of a request, which OpenLLMetry's package does not make (it traces what the client
// sends). The SDK's `Server` registers the handler of each request method with `setRequestHandler`; the handlers of
// `tools/call`, `prompts/get` and `resources/read` are wrapped, so that a tool a server runs is a span of its own, named
// `tools/call <name>`, in the OpenTelemetry conventions for MCP. The trace context a client sent in the request is what
// OpenInference's transport patch has made current when the handler runs, so the span joins the client's trace.

const common = require('./common');

const METHODS = { 'tools/call': 'name', 'prompts/get': 'name', 'resources/read': 'uri' };

function methodOf(schema) {
  try {
    const shape = schema && (schema.shape || (schema._def && typeof schema._def.shape === 'function' && schema._def.shape()));
    const literal = shape && shape.method;
    return literal && (literal.value !== undefined ? literal.value : literal._def && literal._def.value);
  } catch (error) {
    return undefined;
  }
}

function wrapHandler(handler, method, context) {
  const { api, tracer } = context;
  return function impactMcpHandler(request, ...rest) {
    let span;
    let active = api.context.active();
    try {
      const params = (request && request.params) || {};
      const target = params[METHODS[method]];
      span = tracer.startSpan(target ? method + ' ' + target : method, { kind: api.SpanKind.SERVER }, active);
      const attributes = { 'mcp.method.name': method };
      if (method === 'tools/call') {
        attributes['gen_ai.operation.name'] = 'execute_tool';
        attributes['gen_ai.tool.name'] = typeof target === 'string' ? target : undefined;
        if (context.contentOn()) attributes['gen_ai.tool.call.arguments'] = common.jsonText(params.arguments);
      }
      common.setAttributes(span, attributes);
      active = api.trace.setSpan(active, span);
    } catch (error) {
      span = undefined;
    }
    if (!span) return handler.call(this, request, ...rest);
    const end = (result, error) => {
      common.quietly(() => {
        if (error) {
          span.setAttribute('error.type', common.errorType(error));
          span.setStatus({ code: api.SpanStatusCode.ERROR });
        } else if (result && result.isError === true) {
          span.setAttribute('error.type', 'tool_error');
          span.setStatus({ code: api.SpanStatusCode.ERROR });
        } else if (method === 'tools/call' && context.contentOn()) {
          span.setAttribute('gen_ai.tool.call.result', common.jsonText(result && result.content));
        }
        span.end();
      });
    };
    let result;
    try {
      result = api.context.with(active, () => handler.call(this, request, ...rest));
    } catch (error) {
      end(undefined, error);
      throw error;
    }
    if (result && typeof result.then === 'function') {
      return result.then(
        (value) => {
          end(value);
          return value;
        },
        (error) => {
          end(undefined, error);
          throw error;
        }
      );
    }
    end(result);
    return result;
  };
}

/** Wrap Server.prototype.setRequestHandler once. context: { api, tracer, contentOn }. */
function patchServer(moduleExports, context) {
  const Server = moduleExports && moduleExports.Server;
  if (!Server || !Server.prototype) return false;
  return common.wrapMethod(Server.prototype, 'setRequestHandler', (original) =>
    function impactSetRequestHandler(schema, handler, ...rest) {
      const method = methodOf(schema);
      if (method && Object.prototype.hasOwnProperty.call(METHODS, method) && typeof handler === 'function') {
        return original.call(this, schema, wrapHandler(handler, method, context), ...rest);
      }
      return original.call(this, schema, handler, ...rest);
    }
  );
}

module.exports = { patchServer, methodOf };
