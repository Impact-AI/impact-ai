// SPDX-License-Identifier: Apache-2.0
'use strict';

// The server of the library fixture workloads (CommonJS and ES module alike): `POST /chat/<name>` runs the handler of that
// name with the prompt and answers with its text, `GET /healthz` is the probe and `GET /debug/runtime` says what the
// process was started with. The fixtures have no tracing of their own.

const http = require('node:http');

function body(request) {
  return new Promise((resolve) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (error) {
        resolve({});
      }
    });
  });
}

function send(response, status, value) {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(value));
}

/** handlers: { name: async (prompt) => text }; moduleSystem: 'cjs' | 'esm'. */
function serve(handlers, moduleSystem) {
  return http
    .createServer(async (request, response) => {
      try {
        if (request.url === '/healthz') return send(response, 200, { ok: true });
        if (request.url === '/debug/runtime') {
          return send(response, 200, {
            node: process.versions.node,
            nodeOptions: process.env.NODE_OPTIONS || null,
            moduleSystem,
            environment: Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(OTEL_|ANTHROPIC_|IMPACT_)/.test(name))),
          });
        }
        const handler = handlers[String(request.url).replace(/^\/chat\//, '')];
        if (!handler) return send(response, 404, { error: 'no such handler' });
        const ask = await body(request);
        return send(response, 200, { answer: await handler(ask.prompt || 'hi there') });
      } catch (error) {
        return send(response, 500, { error: String(error && error.message) });
      }
    })
    .listen(Number(process.env.PORT) || 8000, '0.0.0.0');
}

module.exports = serve;
