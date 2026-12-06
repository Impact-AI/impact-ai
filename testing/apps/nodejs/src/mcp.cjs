// SPDX-License-Identifier: Apache-2.0
'use strict';

// Fixture workload (CommonJS): the Model Context Protocol SDK, a client that calls a tool of a server in the same process.
// `mcp` goes over the SDK's in-memory transport (no network); `mcp-http` over Streamable HTTP on the loopback, where the
// server handles each request in a context of its own and only the trace context in the request tells it whose call it is.

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const http = require('node:http');
const { z } = require('zod');
const serve = require('./serve.cjs');

function lookupServer() {
  const server = new McpServer({ name: 'lookup-server', version: '1.0.0' });
  server.registerTool('lookup', { description: 'Look something up', inputSchema: { q: z.string() } }, async ({ q }) => ({
    content: [{ type: 'text', text: 'Hello from the stub. (' + q + ')' }],
  }));
  return server;
}

async function connected() {
  const server = lookupServer();
  const client = new Client({ name: 'fixture-client', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

// A stateless Streamable HTTP server: each POST is a server and a transport of its own.
function listening() {
  return new Promise((resolve) => {
    const web = http.createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const server = lookupServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      response.on('close', () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (error) {
        body = undefined;
      }
      await transport.handleRequest(request, response, body);
    });
    web.listen(0, '127.0.0.1', () => resolve(web));
  });
}

serve(
  {
    'mcp-http': async (prompt) => {
      const web = await listening();
      const client = new Client({ name: 'fixture-client', version: '1.0.0' });
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + web.address().port + '/mcp')));
        const result = await client.callTool({ name: 'lookup', arguments: { q: prompt } });
        return result.content[0].text;
      } finally {
        await client.close();
        web.close();
      }
    },
    mcp: async (prompt) => {
      const client = await connected();
      try {
        const result = await client.callTool({ name: 'lookup', arguments: { q: prompt } });
        return result.content[0].text;
      } finally {
        await client.close();
      }
    },
  },
  'cjs'
);
