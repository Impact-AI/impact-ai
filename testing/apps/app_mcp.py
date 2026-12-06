# SPDX-License-Identifier: Apache-2.0

"""Fixture workload (ASGI): an agent loop over MCP's Python SDK, client and server, with no tracing of its own.

POST /agent/mcp: the workload calls its model through the OpenAI SDK; the mock provider (testing/mock/server.py) answers
the first call with a call of the tool `get_weather` and the second with the usual answer, one round of an agent loop.
The tool is served by an MCP server (the SDK's `MCPServer`) and called through the SDK's client over its in-memory
transport, as a workload that talks to an MCP server does. MCP's SDK 2 makes a span for each request and tool call,
client and server, with the global OpenTelemetry tracer, and carries the trace context in the request's `_meta`; the app
sets no tracer provider, so the package registers its own globally for the workload, and those spans reach Impact AI.

POST /agent/mcp-http: the same loop with the server behind Streamable HTTP, on a port of its own in this process: the
request crosses
a socket, and the server's span is a child of the client's span only through the trace context in `_meta`.
"""

import json
import os
import socket

from fastapi import FastAPI
from mcp import Client
from mcp.server.mcpserver import MCPServer
from openai import AsyncOpenAI
from pydantic import BaseModel

app = FastAPI()
STUB = os.environ["STUB_URL"]
TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "get_weather",
            "description": "Weather of a city.",
            "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]},
        },
    }
]

server = MCPServer("weather")


@server.tool()
def get_weather(city: str) -> str:
    """Weather of a city."""
    return f"Sunny in {city}"


class Ask(BaseModel):
    prompt: str = "What is the weather in Paris?"


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/otel/global-tracer-provider")
def global_tracer_provider():
    """The process's global tracer provider, as a library that makes its spans with the global tracer sees it, and the
    GenAI log-event switch the package leaves as the application had it."""
    emit_event = os.environ.get("OTEL_INSTRUMENTATION_GENAI_EMIT_EVENT")
    try:
        from opentelemetry import trace
    except ImportError:
        return {"provider": None, "genaiEmitEvent": emit_event}
    return {"provider": type(trace.get_tracer_provider()).__name__, "genaiEmitEvent": emit_event}


async def agent(prompt: str, client: Client) -> str:
    """One round of an agent loop: the model asks for the tool, the MCP server answers it, the model answers."""
    model = AsyncOpenAI(base_url=STUB + "/v1", api_key="sk-test")
    messages = [{"role": "user", "content": prompt}]
    first = await model.chat.completions.create(model="gpt-4o-mini", messages=messages, tools=TOOLS)
    call = first.choices[0].message.tool_calls[0]
    result = await client.call_tool(call.function.name, json.loads(call.function.arguments))
    messages += [
        first.choices[0].message.model_dump(exclude_none=True),
        {"role": "tool", "tool_call_id": call.id, "content": result.content[0].text},
    ]
    final = await model.chat.completions.create(model="gpt-4o-mini", messages=messages, tools=TOOLS)
    return final.choices[0].message.content


@app.post("/agent/mcp")
async def mcp_agent(ask: Ask):
    async with Client(server) as client:
        return {"answer": await agent(ask.prompt, client)}


@app.post("/agent/mcp-http")
async def mcp_http_agent(ask: Ask):
    """The server's own Streamable HTTP app, served by this process on a second port, called over a socket."""
    import anyio
    import uvicorn

    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    config = uvicorn.Config(server.streamable_http_app(), host="127.0.0.1", port=port, log_level="warning")
    http_server = uvicorn.Server(config)
    async with anyio.create_task_group() as group:
        group.start_soon(http_server.serve)
        while not http_server.started:
            await anyio.sleep(0.05)
        async with Client(f"http://127.0.0.1:{port}/mcp") as client:
            answer = await agent(ask.prompt, client)
        http_server.should_exit = True
    return {"answer": answer}
