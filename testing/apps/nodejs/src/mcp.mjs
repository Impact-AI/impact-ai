// SPDX-License-Identifier: Apache-2.0

// Fixture workload (ES module): the same client and server as mcp.cjs (`mcp` and `mcp-http`), written with import.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import http from 'node:http';
import { z } from 'zod';
import serve from './serve.cjs';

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
  'esm'
);
