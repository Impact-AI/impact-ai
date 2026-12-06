# SPDX-License-Identifier: Apache-2.0

"""The qualification matrix of the Python image: Python 3.11 to 3.14 by the AI libraries the image traces and their
major versions, against the mock providers. scripts/qualify_python.py names the cells.

Every cell runs a fixture workload with the payload injected, the way the Operator injects it, makes its library's model
calls and asks: did the workload start and serve; did each model call arrive as exactly one span with its provider,
model and tokens; did its content arrive on the span or on a span event; and for an agent framework, did its agent and
tool steps arrive in the trace? python/qualification.json holds the answers, and the package traces a library only where
a passing cell matches the workload. This test holds the file to them: when a cell changes it fails and says to run
`make qualify-python`, which runs every cell again and writes the file.

The cells run with IMPACT_QUALIFICATION_MATRIX=1, which arms what the file does not prove, so that the matrix finds what
works whatever the file says; that the package keeps to the file is test_qualification_gate.py's business.
CELL_LIBRARIES (scripts/python-cells.sh) limits a run to some cells (`library` or `library@python`), QUALIFY_DIR makes
every cell write its answer there instead of comparing it, and CELLS_NEWEST=1 runs each library's newest series on its
fixture with its libraries upgraded to their newest releases (the weekly run): a cell then passes when it proves its
library as the committed cells of that library do, inside the proven range.
"""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

import pytest

from conftest import app_image, require_images
from containers import http, run, wait_until

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "scripts"))

import qualify_python as qualify  # noqa: E402

pytestmark = pytest.mark.cells

PROMPT, ANSWER = "What is the weather in Paris?", "Hello from the stub."
# The operations of a model call, as the instrumentations name them. Azure's agent service makes the model call on its
# side: the run the client starts, and polls until it completes, is the call, with the model and the usage of the run.
MODEL_CALLS = {"chat", "generate_content", "text_completion", "start_thread_run"}
# OpenInference's packages (CrewAI's) name a span's kind: LLM, AGENT, TOOL, CHAIN. Their model calls carry llm.*.
KIND = "openinference.span.kind"
WRITE_TO = os.environ.get("QUALIFY_DIR")
# The weekly run: each library's newest series, on its fixture with its libraries upgraded to their newest releases
# (scripts/python-cells.sh newest).
NEWEST = os.environ.get("CELLS_NEWEST") == "1"
CELLS = qualify.cells(qualify.parse(os.environ.get("CELL_LIBRARIES") or ""), newest_only=NEWEST)


def fixture_image(python: str, fixture: str) -> str:
    return app_image(python, f"newest-{fixture or 'app'}") if NEWEST else app_image(python, fixture)


VERSION = "import importlib.metadata as m, sys; print(m.version(sys.argv[1]))"


def uvicorn(app: str) -> list[str]:
    return ["uvicorn", f"{app}:app", "--host", "0.0.0.0", "--port", "8000"]  # noqa: S104


def installed(container, image: str, library: str) -> str | None:
    """The version of the library in the workload: read in the running container, or in one of its own."""
    result = run("exec", container.name, "python", "-I", "-c", VERSION, library, check=False)
    if result.returncode != 0:
        result = run("run", "--rm", image, "python", "-I", "-c", VERSION, library, check=False)
    return result.stdout.strip() or None


def is_model_call(span: dict) -> bool:
    attrs = span["attrs"]
    return span["name"] != "impact.setup" and (
        attrs.get("gen_ai.operation.name") in MODEL_CALLS or attrs.get(KIND) == "LLM"
    )


def complete(span: dict) -> bool:
    """The provider, the model and both token counts."""
    attrs = span["attrs"]
    if attrs.get(KIND) == "LLM":  # an OpenInference model call: llm.provider, llm.model_name and the token counts
        provider, model = attrs.get("llm.provider"), attrs.get("llm.model_name")
        tokens = [attrs.get("llm.token_count.prompt"), attrs.get("llm.token_count.completion")]
    else:  # Azure's SDKs say gen_ai.system, and some name the model only in the response
        provider = attrs.get("gen_ai.provider.name") or attrs.get("gen_ai.system")
        model = attrs.get("gen_ai.request.model") or attrs.get("gen_ai.response.model")
        tokens = [attrs.get("gen_ai.usage.input_tokens"), attrs.get("gen_ai.usage.output_tokens")]
    return bool(provider) and bool(model) and all(isinstance(count, int) and count > 0 for count in tokens)


def innermost(spans: list[dict]) -> list[dict]:
    """The model calls that have no model call below them: a framework that calls a traced provider SDK (Pydantic
    AI over
    OpenAI, LlamaIndex over OpenAI) makes a span of its own for the call, and the SDK's span is its child; the
    call counts
    once, as its innermost span (the way Impact AI counts it). A call with one span is its own innermost."""
    parents = {s.get("parentSpanId") for s in spans if s.get("parentSpanId")}
    return [s for s in spans if s["spanId"] not in parents]


def model_calls(mock, expected: int) -> list[dict]:
    """The model calls' spans (the innermost of each call), once `expected` have arrived and a quiet moment has
    passed: a
    second span for a call arrives in a later batch than the first, so a count taken the moment the expected
    number is in
    would miss it."""
    wait_until(
        lambda: len(innermost([s for s in mock.spans() if is_model_call(s)])) >= expected, timeout=30, message="spans"
    )
    time.sleep(1.5)
    return innermost([s for s in mock.spans() if is_model_call(s)])


def on_span(span: dict, text: str) -> bool:
    return text in json.dumps(span["attrs"])


def in_events(span: dict, text: str) -> bool:
    return text in json.dumps([event.get("attributes", []) for event in span.get("events", [])])


def content(calls: list[dict]) -> str | None:
    """Where the prompt (of every call) and the answer (of the last one, at least) arrived: on the span, on a span event
    (some of it, the rest on the span), or nowhere."""
    if all(on_span(s, PROMPT) for s in calls) and any(on_span(s, ANSWER) for s in calls):
        return "span"

    def seen(span: dict, text: str) -> bool:
        return on_span(span, text) or in_events(span, text)

    if all(seen(s, PROMPT) for s in calls) and any(seen(s, ANSWER) for s in calls):
        return "event"
    return None


def steps(mock, calls: list[dict], tool_only: bool = False) -> bool:
    """The agent step, named, and the tool step, named, in the trace of the model calls (the tool step alone for a
    library that traces tools and not agents)."""
    traces = {s["traceId"] for s in calls}

    def arrived() -> bool:
        trace = [s["attrs"] for s in mock.spans() if s["traceId"] in traces]
        # An OpenTelemetry GenAI step (invoke_agent, execute_tool) or an OpenInference one (the AGENT and TOOL kinds,
        # the agent named by its node, the tool by tool.name).
        agents = [
            a
            for a in trace
            if (a.get("gen_ai.operation.name") == "invoke_agent" and a.get("gen_ai.agent.name"))
            or (a.get(KIND) == "AGENT" and a.get("graph.node.id"))
        ]
        tools = [
            a
            for a in trace
            if (a.get("gen_ai.operation.name") == "execute_tool" and a.get("gen_ai.tool.name"))
            or (a.get(KIND) == "TOOL" and a.get("tool.name"))
        ]
        return bool((agents or tool_only) and tools)

    try:
        return bool(wait_until(arrived, timeout=20, message="the agent and tool steps"))
    except AssertionError:
        return False


def carried_global_libraries(app, image: str, own: str) -> list[str]:
    """The cells of libraries that make their spans with the global tracer which this workload's image also carries,
    at a version a cell proves (openai-agents depends on mcp 2): the package registers its stand-in for those too."""
    carried = []
    for key, variant in qualify.VARIANTS.items():
        if variant.global_provider and variant.library != own:
            version = installed(app, image, variant.library)
            if version and key == f"{variant.library}-{qualify.series(version)}":
                carried.append(key)
    return carried


def measure(start_app, mock, python: str, name: str) -> tuple[dict, dict]:
    """One cell: did the workload start and serve, did its model calls arrive, where is the content, and the steps;
    and what the workload says of its process after the calls: the type of its global tracer provider ("unread" when
    the workload did not serve) and, where it tells, its GenAI log-event switch."""
    variant = qualify.VARIANTS[name]
    image = fixture_image(python, variant.fixture)
    result = {
        "python": python,
        "library": variant.library,
        "major": None,
        "version": None,
        "setting": variant.setting,
        "started": False,
        "traced": False,
        "content": None,
        "steps": False if variant.agent else None,
    }
    process: dict = {"provider": "unread"}
    app = start_app(image, uvicorn(variant.app), env={"IMPACT_QUALIFICATION_MATRIX": "1"})
    try:
        wait_until(lambda: http("GET", f"{app.url}/healthz")[0] == 200, timeout=90, message="the workload to start")
        answers = [http("POST", f"{app.url}{path}", {"prompt": PROMPT}, timeout=90) for path in variant.requests]
        result["started"] = all(answer == (200, {"answer": ANSWER}) for answer in answers)
        if result["started"]:
            calls = model_calls(mock, variant.calls)
            result["traced"] = len(calls) == variant.calls and all(complete(s) for s in calls)
            result["content"] = content(calls)
            if variant.agent:
                result["steps"] = steps(mock, calls, variant.steps_of == "tool")
            # What the process's global tracer provider is once its libraries made their calls.
            process = http("GET", f"{app.url}/otel/global-tracer-provider")[1]
            if process.get("provider") == "GlobalProvider" and not variant.global_provider:
                process["carries"] = carried_global_libraries(app, image, variant.library)
    except AssertionError:
        pass  # the workload did not start, or the spans did not come: the cell says so
    result["version"] = installed(app, image, variant.library)
    result["major"] = qualify.series(result["version"])
    if not (result["started"] and result["traced"]):
        print(f"{python} {name}: {result}\n{app.logs()[-4000:]}")  # what a failing cell shows in the job's log
    return result, process


@pytest.mark.parametrize(("python", "name"), CELLS, ids=[f"python{p}-{n}" for p, n in CELLS])
def test_the_cell_is_what_the_qualification_says(start_app, mock, python, name):
    require_images(fixture_image(python, qualify.VARIANTS[name].fixture))
    result, process = measure(start_app, mock, python, name)
    assert result["version"], f"the workload of {name} on Python {python} has no {qualify.VARIANTS[name].library}"
    if result["started"]:
        # The package gives its provider to each instrumentation and registers it globally only for a library that makes
        # its spans with the global tracer (global_provider.py), so after the libraries made their calls the global
        # provider is still OpenTelemetry's default (or OpenTelemetry is not importable by the application at all), or
        # for such a library the package's stand-in.
        if qualify.VARIANTS[name].global_provider:
            assert process["provider"] == "GlobalProvider", f"the global tracer provider is {process}"
        elif process["provider"] == "GlobalProvider":
            # the stand-in, for another library of the image that makes its spans with the global tracer
            assert process.get("carries"), f"the global tracer provider is {process}, and no library asks for it"
        else:
            assert process["provider"] in (None, "ProxyTracerProvider"), f"the global tracer provider is {process}"
        # Nor does an instrumentation leave a switch in the process's environment that the workload did not set (the
        # GenAI log-event switch would send a log event per call to the application's own logger provider).
        assert process.get("genaiEmitEvent") is None, f"the process's environment was changed: {process}"
    if WRITE_TO:
        Path(WRITE_TO).mkdir(parents=True, exist_ok=True)
        (Path(WRITE_TO) / f"python{python}-{name}.json").write_text(json.dumps(result, indent=2) + "\n")
    if NEWEST:
        verdict = qualify.newest_verdict(json.loads(qualify.TABLE.read_text()), result)
        assert verdict.passed, verdict.text
        print(verdict.text)
        return
    if WRITE_TO:
        return
    committed = {qualify.key(c): c for c in json.loads(qualify.TABLE.read_text())["cells"]}
    key = qualify.key(result)
    assert key in committed, f"no cell for {key} in python/qualification.json: run `make qualify-python`"
    assert result == committed[key], (
        f"the cell changed: run `make qualify-python`\n  now:       {result}\n  committed: {committed[key]}"
    )
