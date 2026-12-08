# SPDX-License-Identifier: Apache-2.0

"""CrewAI's steps, traced by the kit itself: a crew's kickoff, each task an agent works on, and each tool it uses.

Each step is a span in OpenTelemetry's GenAI conventions, as the other agent frameworks' are, and each model call is the
provider SDK's own span under its agent's (OpenAI's, through OpenTelemetry's GenAI package):

* a crew's kickoff (`Crew.kickoff`, and its native async form `akickoff`): `invoke_workflow <crew name>`, with
  `gen_ai.operation.name` `invoke_workflow`, `gen_ai.workflow.name` and the crew's id in `crewai.crew.id`;
* an agent working on a task (`Agent.execute_task`, `aexecute_task`; a coworker a task is delegated to as well):
  `invoke_agent <role>`, with `gen_ai.operation.name` `invoke_agent`, `gen_ai.agent.name`, where the task has a name
  `crewai.task.name`, and, where the workload's content setting keeps content on the span (the kit's default), the
  task it was given (`gen_ai.input.messages`: its description and the context from the tasks before it) and its
  answer (`gen_ai.output.messages`);
* a tool's run (`BaseTool.run` and `arun`, and those of the `Tool` that CrewAI's `@tool` makes, which a model's native
  function calls take; `CrewStructuredTool.invoke` and `ainvoke`, which CrewAI's own tool loop takes for a model
  without them, and which call the tool's function, never its `run`): `execute_tool <tool name>`, with
  `gen_ai.operation.name` `execute_tool`, `gen_ai.tool.name` and, where the workload's content setting keeps content
  on the span (the kit's default), its arguments and its result.

A span is named after what the developer named, never after a run: the crew's name, the agent's role as written before
CrewAI fills in a kickoff's inputs (`{topic} researcher` stays that), the tool's name. The exception is a crew copied
after a kickoff with inputs: CrewAI's copy keeps no role as written, so its agents' steps carry the roles as filled in.
A run's ids are attributes, and an agent has no `gen_ai.agent.id`: CrewAI gives every agent object a new one, and
impact.ai counts an agent by its id and name. Content is text the step already holds, never a serialization of CrewAI's
objects: serializing them at every step is what made the package that traced CrewAI before this one cost more than the
overhead budget. Nothing of a crew's own input and output is recorded: its agents' steps carry their tasks and answers.
A step that raises is marked with the error's type (`error.type`) and no message, which can hold content.

A flow (`Flow.kickoff`) and an agent run on its own (`Agent.kickoff`) are no steps of their own: their model calls and
tool runs are traced. Nothing here reaches the application: a step that cannot be traced runs as it would without the
kit.

Imported when the application imports CrewAI, where the tracer provider is built: it needs the OpenTelemetry API.
"""

from __future__ import annotations

import functools
import inspect
import json

from opentelemetry import context, trace
from opentelemetry.trace import Status, StatusCode

from impact_instrumentation import instrumentors
from impact_instrumentation._version import __version__

SCOPE = "impact_instrumentation.crewai"
OPERATION = "gen_ai.operation.name"
# Marks a method the package wrapped, so that it is never wrapped twice.
WRAPPED = "_impact_crewai_step"


class CrewAIInstrumentor:
    """Wraps the methods of CrewAI's crew, agent and tools that run its steps, with the kit's tracer provider."""

    def instrument(self, *, tracer_provider=None, **_options) -> None:
        from crewai import Agent, Crew
        from crewai.tools import base_tool, structured_tool

        steps = Steps(trace.get_tracer(SCOPE, __version__, tracer_provider), instrumentors.content_on_span())
        wrap(Crew, "kickoff", steps.crew)
        wrap(Crew, "akickoff", steps.crew)
        wrap(Agent, "execute_task", steps.agent)
        wrap(Agent, "aexecute_task", steps.agent)
        # `Tool` (what `@tool` makes) runs its function in a `run` and `arun` of its own, never through BaseTool's.
        for owner in (base_tool.BaseTool, getattr(base_tool, "Tool", None)):
            for name in ("run", "arun"):
                wrap(owner, name, steps.tool)
        for name in ("invoke", "ainvoke"):
            wrap(getattr(structured_tool, "CrewStructuredTool", None), name, steps.structured_tool)


def wrap(owner, name: str, step) -> None:
    """Replace a method the class defines itself with one that runs it as the step `step` describes."""
    original = vars(owner).get(name) if owner is not None else None
    if not callable(original) or getattr(original, WRAPPED, False):
        return

    if inspect.iscoroutinefunction(original):

        @functools.wraps(original)
        async def method(self, *args, **kwargs):
            started = step(self, args, kwargs)
            if started is None:
                return await original(self, *args, **kwargs)
            span, token, finish = started
            try:
                result = await original(self, *args, **kwargs)
                finish(span, result)
                return result
            except Exception as error:
                failed(span, error)
                raise
            finally:
                end(span, token)

    else:

        @functools.wraps(original)
        def method(self, *args, **kwargs):
            started = step(self, args, kwargs)
            if started is None:
                return original(self, *args, **kwargs)
            span, token, finish = started
            try:
                result = original(self, *args, **kwargs)
                finish(span, result)
                return result
            except Exception as error:
                failed(span, error)
                raise
            finally:
                end(span, token)

    setattr(method, WRAPPED, True)
    setattr(owner, name, method)


class Steps:
    """What each step's span is called and carries. A step returns (span, context token, what to record of the result),
    or None where it makes no span; one that fails returns None too, and the method runs untraced."""

    def __init__(self, tracer, content: bool) -> None:
        self.tracer = tracer
        self.content = content

    def start(self, name: str, attributes: dict, finish) -> tuple:
        span = self.tracer.start_span(name, attributes=attributes)
        return span, context.attach(trace.set_span_in_context(span)), finish

    def crew(self, crew, _args, _kwargs) -> tuple | None:
        try:
            if getattr(crew, "stream", False):
                return None  # a streaming kickoff runs the crew in a kickoff of its own, which is the step
            name = text(getattr(crew, "name", None)) or "crew"
            attributes = {OPERATION: "invoke_workflow", "gen_ai.workflow.name": name}
            crew_id = getattr(crew, "id", None)
            if crew_id is not None:
                attributes["crewai.crew.id"] = str(crew_id)
            return self.start(f"invoke_workflow {name}", attributes, ignore)
        except Exception:  # noqa: BLE001 - the crew runs untraced rather than not at all
            return None

    def agent(self, agent, args, kwargs) -> tuple | None:
        try:
            # The role as written: CrewAI keeps it from before a kickoff's inputs are filled in.
            role = text(getattr(agent, "_original_role", None)) or text(getattr(agent, "role", None))
            attributes = {OPERATION: "invoke_agent"}
            if role:
                attributes["gen_ai.agent.name"] = role
            task = args[0] if args else kwargs.get("task")
            task_name = text(getattr(task, "name", None))
            if task_name:
                attributes["crewai.task.name"] = task_name
            if self.content:
                given = args[1] if len(args) > 1 else kwargs.get("context")
                parts = [part(getattr(task, "description", None)), part(given)]
                parts = [p for p in parts if p]
                if parts:
                    attributes["gen_ai.input.messages"] = as_json([{"role": "user", "parts": parts}])
            return self.start(f"invoke_agent {role}" if role else "invoke_agent", attributes, self.agent_result)
        except Exception:  # noqa: BLE001 - the agent runs untraced rather than not at all
            return None

    def agent_result(self, span, result) -> None:
        if not self.content:
            return
        try:
            # CrewAI's agent answers with text; an output object carries it as `raw`
            answer = part(result if isinstance(result, str) else getattr(result, "raw", None))
            if answer:
                message = {"role": "assistant", "parts": [answer], "finish_reason": "stop"}
                span.set_attribute("gen_ai.output.messages", as_json([message]))
        except Exception:  # noqa: BLE001, S110 - the span goes without it
            pass

    def tool(self, tool, args, kwargs) -> tuple | None:
        return self.tool_step(tool, lambda: {"args": list(args), "kwargs": kwargs} if args else kwargs)

    def structured_tool(self, tool, args, kwargs) -> tuple | None:
        # invoke(input, config=None, **kwargs): the arguments are the input, the config is CrewAI's
        return self.tool_step(tool, lambda: args[0] if args else kwargs.get("input"))

    def tool_step(self, tool, arguments) -> tuple | None:
        try:
            name = text(getattr(tool, "name", None))
            attributes = {OPERATION: "execute_tool"}
            if name:
                attributes["gen_ai.tool.name"] = name
            if self.content:
                given = arguments()
                attributes["gen_ai.tool.call.arguments"] = given if isinstance(given, str) else as_json(given)
            return self.start(f"execute_tool {name}" if name else "execute_tool", attributes, self.tool_result)
        except Exception:  # noqa: BLE001 - the tool runs untraced rather than not at all
            return None

    def tool_result(self, span, result) -> None:
        if self.content:
            try:
                span.set_attribute("gen_ai.tool.call.result", result if isinstance(result, str) else as_json(result))
            except Exception:  # noqa: BLE001, S110 - the span goes without it
                pass


def ignore(_span, _result) -> None:
    return None


def failed(span, error: BaseException) -> None:
    try:
        span.set_attribute("error.type", type(error).__qualname__)
        span.set_status(Status(StatusCode.ERROR))
    except Exception:  # noqa: BLE001, S110 - the error goes on to the application as it is
        pass


def end(span, token) -> None:
    try:
        context.detach(token)
        span.end()
    except Exception:  # noqa: BLE001, S110 - a span that cannot end is lost, never the application's result
        pass


def part(value) -> dict | None:
    """A text part of a GenAI message, for text that is not empty; None for anything else."""
    return {"type": "text", "content": value} if isinstance(value, str) and value.strip() else None


def text(value) -> str:
    """A name as the span carries it: text, stripped; empty for anything else."""
    return value.strip() if isinstance(value, str) else ""


def as_json(value) -> str:
    return json.dumps(value, default=str, ensure_ascii=False)
