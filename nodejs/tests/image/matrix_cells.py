# SPDX-License-Identifier: Apache-2.0

"""What a cell of the Node.js qualification matrix is: the fixture workloads, the calls each one makes and what a
traced call looks like.

Two things read this and nothing else: the container matrix (test_nodejs_matrix.py, which runs the fixture images) and
the local runner (scripts/qualify_nodejs_local.py, which runs the same fixtures on a Node.js of the machine, with the
payload assembled from nodejs/ and the mock server as a process). Both ask the same questions of the same spans, so
they cannot disagree about what a cell says. Standard library only.
"""

from __future__ import annotations

import fnmatch
from dataclasses import dataclass

from nodejs_support import has_content, llm_spans, settle, setup_reports, wait_ready, wait_until

MODULES = ["cjs", "esm"]


@dataclass(frozen=True)
class Call:
    """One request to a fixture workload and the model calls it makes, each as its innermost span: their names, sorted.
    `None` is the plain case, one call that carries the prompt and the answer."""

    handler: str
    spans: tuple[str, ...] | None = None


@dataclass(frozen=True)
class Variant:
    """A directory of testing/apps/nodejs/versions: one library at one version, as a workload of its own.

    `library` is the name its cells carry (the qualification's `library`), `package` the npm package whose version a
    cell
    reports, `script` the file the workload starts (`<script>.cjs` or `<script>.mjs`), `sources` the files of
    testing/apps/nodejs/src the image builder puts beside it and `calls` what a cell asks of it. A cell is traced when
    every call is one span set with its content.
    """

    library: str
    package: str
    script: str
    calls: tuple[Call, ...]
    sources: tuple[str, ...]


def plain(library: str, package: str, script: str | None = None, handler: str | None = None) -> Variant:
    script = script or library
    return Variant(library, package, script, (Call(handler or library),), (f"{script}.cjs", f"{script}.mjs"))


VARIANTS: dict[str, Variant] = {
    "openai-4": plain("openai", "openai"),
    "openai-5": plain("openai", "openai"),
    "openai-6": plain("openai", "openai"),
    "openai-7": plain("openai", "openai"),
    "anthropic-0": plain("anthropic", "@anthropic-ai/sdk"),
    "anthropic-1": plain("anthropic", "@anthropic-ai/sdk"),
    # An MCP call is the tool call the server handled; Mastra's, the model call of its agent (the kit's exporter)
    "mcp-1": Variant("mcp", "@modelcontextprotocol/sdk", "mcp", (Call("mcp"),), ("mcp.cjs", "mcp.mjs", "serve.cjs")),
    "mastra-1": Variant(
        "mastra", "@mastra/core", "mastra", (Call("mastra"),), ("mastra.cjs", "mastra.mjs", "serve.cjs")
    ),
}


def _library(library: str, package: str, script: str, calls: list[Call]) -> Variant:
    return Variant(library, package, script, tuple(calls), (f"{script}.cjs", f"{script}.mjs", "serve.cjs"))


def spans(handler: str, *names: str) -> Call:
    return Call(handler, tuple(sorted(names)))


GENAI = "generate_content gemini-2.5-flash"
BEDROCK = [
    spans("bedrock", "bedrock.converse"),
    spans("bedrock-stream", "bedrock.converse"),
    spans("bedrock-invoke", "bedrock.invoke_model"),
    spans("bedrock-invoke-stream", "bedrock.invoke_model"),
]
# A call counts once, as its innermost span (nodejs_support.innermost): the provider's span below a framework's span
# for the
# same call (LangChain.js's chat model, the Agents SDK's response, the AI SDK's step and agent, Google's ADK model
# span and
# the Gen AI SDK's span under it). The OpenAI Agents SDK's workload makes two model calls and runs one tool.
AI = ["chat gpt-4o-mini"]
LANGCHAIN = ["OpenAI Chat Completions"]
OPENAI_AGENTS = ["OpenAI Responses", "OpenAI Responses", "lookup"]
ADK = [GENAI]
MISTRAL = "chat mistral-small-latest"

for _name, _variant in {
    "bedrock-3": _library("bedrock", "@aws-sdk/client-bedrock-runtime", "bedrock", BEDROCK),
    "bedrock-agent-3": _library(
        "bedrock-agent",
        "@aws-sdk/client-bedrock-agent-runtime",
        "bedrock-agent",
        [spans("bedrock-agent", "bedrock.invoke_agent")],
    ),
    "langchain-1": _library("langchain", "@langchain/core", "langchain", [spans("langchain", *LANGCHAIN)]),
    "langgraph-1": _library("langgraph", "@langchain/langgraph", "langchain", [spans("langgraph", *LANGCHAIN)]),
    "ai-7": _library("ai", "ai", "ai", [spans("ai", *AI), spans("ai-stream", *AI)]),
    "openai-agents-0": _library(
        "openai-agents", "@openai/agents", "openai-agents", [spans("openai-agents", *OPENAI_AGENTS)]
    ),
    "adk-1": _library("adk", "@google/adk", "adk", [spans("adk", *ADK)]),
    "adk-2": _library("adk", "@google/adk", "adk", [spans("adk", *ADK)]),
    **{
        f"genai-{major}": _library(
            "genai", "@google/genai", "genai", [spans("genai", GENAI), spans("genai-stream", GENAI)]
        )
        for major in (1, 2, 3)
    },
    **{
        f"mistral-{major}": _library(
            "mistral", "@mistralai/mistralai", "mistral", [spans("mistral", MISTRAL), spans("mistral-stream", MISTRAL)]
        )
        for major in (1, 2, 3)
    },
}.items():
    VARIANTS[_name] = _variant

# The oldest release of a series, in a fixture directory of its own beside the newest one: the same workload, a cell
# of the
# same library and major version (the cell carries the newest version and is traced only where the oldest is too).
for _name in (
    "bedrock-3",
    "bedrock-agent-3",
    "langchain-1",
    "langgraph-1",
    "ai-7",
    "openai-agents-0",
    "genai-1",
    "adk-1",
    "mistral-1",
):
    VARIANTS[f"{_name}-old"] = VARIANTS[_name]

# Fixture directories that are not matrix cells but carry sources of their own.
OTHER_SOURCES: dict[str, tuple[str, ...]] = {
    "express": ("express.cjs",),
    "own-otel": ("openai.cjs", "own-otel.cjs"),
    "langsmith": ("langsmith.cjs",),
    "context": ("context.cjs",),
}


def sources_of(directory: str) -> tuple[str, ...]:
    """The files of testing/apps/nodejs/src that belong beside a fixture directory (the build copies them there)."""
    if directory in VARIANTS:
        return VARIANTS[directory].sources
    for pattern, files in OTHER_SOURCES.items():
        if fnmatch.fnmatch(directory, pattern):
            return files
    return ()


def measure(start, mock, node: str, module: str, variant: str, version: str) -> dict:
    """One cell: did the workload start, and did every call arrive as the spans it should, with its content?

    `start(command, directory, env)` starts the workload and returns something with `url` and `logs()`; `mock` is the
    mock server that receives its spans; `version` is the installed version of the variant's package."""
    spec = VARIANTS[variant]
    extension = "mjs" if module == "esm" else "cjs"
    result = {
        "node": int(node),
        "tree": None,
        "module": module,
        "library": spec.library,
        "major": int(version.split(".")[0]),
        "version": version,
        "started": False,
        "traced": False,
    }
    app = start(["node", f"{spec.script}.{extension}"], f"/apps/{variant}", {"IMPACT_NODEJS_ESM": "on"})
    try:
        wait_ready(app, timeout=40)
        calls = [call_once(app, mock, call) for call in spec.calls]
        result["started"] = all(status == 200 for status, _ in calls)
        if result["started"]:
            reports = setup_reports(mock)
            result["traced"] = all(ok for _, ok in calls) and bool(reports)
    except AssertionError:
        pass  # the application did not start, or no span came
    # the report is made before the application loads: it says which tree this Node uses, even when the application
    # broke
    try:
        wait_until(lambda: setup_reports(mock), timeout=5, message="the setup report")
        result["tree"] = setup_reports(mock)[0]["attrs"].get("impact.setup.node.tree")
    except AssertionError:
        pass
    return result


def call_once(app, mock, call: Call) -> tuple[int, bool]:
    """(status, whether the spans of the call are as expected): the spans this call added, none that earlier calls
    made."""
    from nodejs_support import ask

    before = len(llm_spans(mock))
    status, _ = ask(app, call.handler)
    if status != 200:
        return status, False
    expected = 1 if call.spans is None else len(call.spans)
    spans = settle(mock, before + expected, timeout=15)[before:]
    names = sorted(span["name"] for span in spans)
    shaped = len(spans) == 1 if call.spans is None else names == sorted(call.spans)
    return status, shaped and any(has_content(span) for span in spans)
