# SPDX-License-Identifier: Apache-2.0

"""CrewAI's steps as the kit traces them (crewai_steps.py), on stand-ins for the classes of CrewAI 1.15 it wraps: a
crew's kickoff, an agent working on a task and a tool's run are spans named after what the developer named, the methods
return what they returned, and nothing of the kit reaches the application."""

from __future__ import annotations

import asyncio
import inspect
import json
import re
import sys
import types
import uuid

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import StatusCode

from impact_instrumentation import crewai_steps

UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


def fake_crewai(monkeypatch):
    """The methods of CrewAI's classes that run a crew's steps, as CrewAI 1.15 calls them: Crew.kickoff (and akickoff)
    runs each task through its agent's execute_task (aexecute_task), which runs tools through run (arun); `Tool`, what
    `@tool` makes, has a run of its own. CrewAI's own tool loop, for a model without native function calls, runs a tool
    through its structured form, whose invoke (ainvoke) calls the tool's function and never its run. A streaming kickoff
    runs the crew in a kickoff of its own, as CrewAI's does."""

    class BaseTool:
        def __init__(self, name):
            self.name = name

        def run(self, *args, **kwargs):
            return self._run(*args, **kwargs)

        async def arun(self, *args, **kwargs):
            return self._run(*args, **kwargs)

    class Tool(BaseTool):
        def __init__(self, name, func):
            super().__init__(name)
            self.func = func

        def run(self, *args, **kwargs):
            return self.func(*args, **kwargs)

        async def arun(self, *args, **kwargs):
            return await self.func(*args, **kwargs)

    class CrewStructuredTool:
        def __init__(self, name, func):
            self.name, self.func = name, func

        def invoke(self, input, config=None, **kwargs):
            return self.func(**input, **kwargs)

        async def ainvoke(self, input, config=None, **kwargs):
            return self.func(**input, **kwargs)

    class Agent:
        def __init__(self, role):
            self.role, self._original_role, self.id = role, None, uuid.uuid4()

        def interpolate_inputs(self, inputs):
            if self._original_role is None:
                self._original_role = self.role
            self.role = self._original_role.format(**inputs)

        def execute_task(self, task, context=None, tools=None):
            return task.work()

        async def aexecute_task(self, task, context=None, tools=None):
            result = task.work()
            return await result if inspect.isawaitable(result) else result

    class Task:
        def __init__(self, agent, work, name=None, description=None):
            self.agent, self.work, self.name, self.description = agent, work, name, description

    class Crew:
        def __init__(self, tasks, name="crew", stream=False):
            self.tasks, self.name, self.stream, self.id = tasks, name, stream, uuid.uuid4()

        def kickoff(self, inputs=None):
            if self.stream:
                self.stream = False
                try:
                    return self.kickoff(inputs)
                finally:
                    self.stream = True
            for task in self.tasks if inputs else ():
                task.agent.interpolate_inputs(inputs)
            return [task.agent.execute_task(task) for task in self.tasks]

        async def akickoff(self, inputs=None):
            return [await task.agent.aexecute_task(task) for task in self.tasks]

    crewai = types.ModuleType("crewai")
    crewai.Agent, crewai.Crew, crewai.Task = Agent, Crew, Task
    tools = types.ModuleType("crewai.tools")
    base_tool = types.ModuleType("crewai.tools.base_tool")
    base_tool.BaseTool, base_tool.Tool = BaseTool, Tool
    structured_tool = types.ModuleType("crewai.tools.structured_tool")
    structured_tool.CrewStructuredTool = CrewStructuredTool
    crewai.tools, tools.base_tool, tools.structured_tool = tools, base_tool, structured_tool
    for module in (crewai, tools, base_tool, structured_tool):
        monkeypatch.setitem(sys.modules, module.__name__, module)
    return crewai, base_tool


@pytest.fixture
def traced(monkeypatch):
    """CrewAI's stand-ins, instrumented with a tracer provider of their own whose spans are kept in memory."""

    def make(content_mode: str | None = None):
        if content_mode is None:
            monkeypatch.delenv("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", raising=False)
        else:
            monkeypatch.setenv("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", content_mode)
        crewai, base_tool = fake_crewai(monkeypatch)
        memory = InMemorySpanExporter()
        provider = TracerProvider()
        provider.add_span_processor(SimpleSpanProcessor(memory))
        crewai_steps.CrewAIInstrumentor().instrument(tracer_provider=provider, skip_dep_check=True)
        return crewai, base_tool, memory

    return make


def weather_crew(crewai, base_tool, city="Paris", fail=False, name="crew"):
    """A crew of one agent, whose role CrewAI fills in from the kickoff's inputs, and one tool."""

    def get_weather(city):
        if fail:
            raise ValueError(f"no weather for {city}, the secret city")
        return f"Sunny in {city}"

    tool = base_tool.Tool("get_weather", get_weather)
    agent = crewai.Agent("{topic} weather agent")
    task = crewai.Task(agent, lambda: tool.run(city=city), name="forecast", description=f"Find the weather in {city}")
    return crewai.Crew([task], name=name)


# The attributes that hold content, which the workload's content setting decides on.
CONTENT = ("gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.tool.call.arguments", "gen_ai.tool.call.result")


def by_name(memory):
    return {span.name: span for span in memory.get_finished_spans()}


def test_a_crew_its_agent_s_task_and_its_tool_are_steps_in_the_genai_conventions(traced):
    crewai, base_tool, memory = traced()
    crew = weather_crew(crewai, base_tool)
    assert crew.kickoff(inputs={"topic": "Vienna"}) == ["Sunny in Paris"]
    spans = by_name(memory)
    assert set(spans) == {"invoke_workflow crew", "invoke_agent {topic} weather agent", "execute_tool get_weather"}
    workflow = spans["invoke_workflow crew"]
    agent = spans["invoke_agent {topic} weather agent"]
    tool = spans["execute_tool get_weather"]
    assert dict(workflow.attributes) == {
        "gen_ai.operation.name": "invoke_workflow",
        "gen_ai.workflow.name": "crew",
        "crewai.crew.id": str(crew.id),
    }
    assert {key: value for key, value in agent.attributes.items() if key not in CONTENT} == {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": "{topic} weather agent",
        "crewai.task.name": "forecast",
    }
    assert tool.attributes["gen_ai.operation.name"] == "execute_tool"
    assert tool.attributes["gen_ai.tool.name"] == "get_weather"
    # one inside the other, so that the model calls an agent makes are its own
    assert tool.parent.span_id == agent.context.span_id
    assert agent.parent.span_id == workflow.context.span_id
    assert workflow.instrumentation_scope.name == "impact_instrumentation.crewai"


def test_a_span_is_named_after_what_the_developer_named_never_after_a_run(traced):
    # Each kickoff makes new crew and agent objects with new ids, and fills the kickoff's inputs into the agent's role:
    # the span names stay the same, and the run's id is an attribute.
    crewai, base_tool, memory = traced()
    names = []
    for topic in ("Vienna", "Paris"):
        weather_crew(crewai, base_tool).kickoff(inputs={"topic": topic})
        names.append(sorted(span.name for span in memory.get_finished_spans()))
        memory.clear()
    assert names[0] == names[1]
    assert not [name for name in names[0] if UUID.search(name) or "Vienna" in name]


def test_an_agent_has_no_id_impact_ai_would_count_as_a_new_agent_every_run(traced):
    crewai, base_tool, memory = traced()
    weather_crew(crewai, base_tool).kickoff()
    assert not [span.name for span in memory.get_finished_spans() if "gen_ai.agent.id" in span.attributes]


def test_an_agent_s_task_and_answer_are_on_its_span_by_default(traced):
    crewai, base_tool, memory = traced()
    weather_crew(crewai, base_tool).kickoff(inputs={"topic": "Vienna"})
    agent = by_name(memory)["invoke_agent {topic} weather agent"]
    assert json.loads(agent.attributes["gen_ai.input.messages"]) == [
        {"role": "user", "parts": [{"type": "text", "content": "Find the weather in Paris"}]}
    ]
    assert json.loads(agent.attributes["gen_ai.output.messages"]) == [
        {"role": "assistant", "parts": [{"type": "text", "content": "Sunny in Paris"}], "finish_reason": "stop"}
    ]


def test_the_context_an_agent_is_given_from_the_tasks_before_its_own_is_part_of_its_task(traced):
    crewai, _, memory = traced()
    agent = crewai.Agent("Writer")
    task = crewai.Task(agent, lambda: "A sunny day in Paris.", description="Write the forecast")
    assert agent.execute_task(task, context="Sunny in Paris") == "A sunny day in Paris."
    (span,) = memory.get_finished_spans()
    assert json.loads(span.attributes["gen_ai.input.messages"]) == [
        {
            "role": "user",
            "parts": [
                {"type": "text", "content": "Write the forecast"},
                {"type": "text", "content": "Sunny in Paris"},
            ],
        }
    ]


def test_an_answer_that_is_not_text_is_sent_as_the_text_it_carries_or_not_at_all(traced):
    crewai, _, memory = traced()
    agent = crewai.Agent("Writer")
    output = types.SimpleNamespace(raw="A sunny day in Paris.")
    agent.execute_task(crewai.Task(agent, lambda: output, description="Write the forecast"))
    agent.execute_task(crewai.Task(agent, lambda: {"forecast": "sunny"}, description="Write the forecast"))
    carried, other = memory.get_finished_spans()
    assert json.loads(carried.attributes["gen_ai.output.messages"])[0]["parts"] == [
        {"type": "text", "content": "A sunny day in Paris."}
    ]
    assert "gen_ai.output.messages" not in other.attributes


def test_a_tool_s_arguments_and_result_are_on_its_span_by_default(traced):
    crewai, base_tool, memory = traced()
    weather_crew(crewai, base_tool).kickoff()
    tool = by_name(memory)["execute_tool get_weather"]
    assert tool.attributes["gen_ai.tool.call.arguments"] == '{"city": "Paris"}'
    assert tool.attributes["gen_ai.tool.call.result"] == "Sunny in Paris"


@pytest.mark.parametrize("mode", ["NO_CONTENT", "event_only"])
def test_the_workload_s_content_setting_keeps_them_off(traced, mode):
    crewai, base_tool, memory = traced(mode)
    weather_crew(crewai, base_tool).kickoff()
    for span in memory.get_finished_spans():
        assert not [key for key in span.attributes if key in CONTENT], span.name
        assert "Paris" not in str(dict(span.attributes)), span.name


def test_a_tool_crewai_s_own_tool_loop_runs_through_its_structured_form_is_one_step(traced):
    crewai, base_tool, memory = traced()

    class Weather(base_tool.BaseTool):
        def _run(self, city):
            return f"Sunny in {city}"

    weather = Weather("get_weather")
    # what CrewAI's to_structured_tool makes of it: its function is the tool's _run, never its run
    structured = crewai.tools.structured_tool.CrewStructuredTool("get_weather", weather._run)
    fingerprint = {"metadata": {"fingerprint": "f-1"}}
    assert structured.invoke(input={"city": "Paris"}, config=fingerprint) == "Sunny in Paris"
    assert asyncio.run(structured.ainvoke(input={"city": "Vienna"}, config=fingerprint)) == "Sunny in Vienna"
    spans = memory.get_finished_spans()
    assert [span.name for span in spans] == ["execute_tool get_weather"] * 2
    assert [span.attributes["gen_ai.tool.call.arguments"] for span in spans] == [
        '{"city": "Paris"}',
        '{"city": "Vienna"}',
    ]
    assert [span.attributes["gen_ai.tool.call.result"] for span in spans] == ["Sunny in Paris", "Sunny in Vienna"]


def test_a_result_that_is_not_text_is_sent_as_json(traced):
    crewai, base_tool, memory = traced()
    tool = base_tool.Tool("lookup", lambda **kwargs: {"found": [1, 2]})
    assert tool.run(ids=[1, 2]) == {"found": [1, 2]}
    (span,) = memory.get_finished_spans()
    assert span.attributes["gen_ai.tool.call.arguments"] == '{"ids": [1, 2]}'
    assert span.attributes["gen_ai.tool.call.result"] == '{"found": [1, 2]}'


def test_a_step_that_raises_says_the_error_s_type_never_its_message(traced):
    crewai, base_tool, memory = traced()
    with pytest.raises(ValueError, match="the secret city"):
        weather_crew(crewai, base_tool, fail=True).kickoff()
    for span in memory.get_finished_spans():
        assert span.status.status_code is StatusCode.ERROR, span.name
        assert span.status.description is None, span.name
        assert span.attributes["error.type"] == "ValueError", span.name
        assert not span.events, span.name


def test_the_async_forms_are_the_same_steps(traced):
    crewai, base_tool, memory = traced()

    async def get_weather(city):
        return f"Sunny in {city}"

    tool = base_tool.Tool("get_weather", get_weather)
    crew = crewai.Crew([crewai.Task(crewai.Agent("Weather agent"), lambda: tool.arun(city="Paris"))])
    assert asyncio.run(crew.akickoff()) == ["Sunny in Paris"]
    spans = by_name(memory)
    assert set(spans) == {"invoke_workflow crew", "invoke_agent Weather agent", "execute_tool get_weather"}
    assert spans["invoke_agent Weather agent"].parent.span_id == spans["invoke_workflow crew"].context.span_id


def test_a_streaming_kickoff_is_one_crew_step(traced):
    crewai, base_tool, memory = traced()
    crew = weather_crew(crewai, base_tool)
    crew.stream = True
    crew.kickoff()
    assert [span.name for span in memory.get_finished_spans()].count("invoke_workflow crew") == 1


def test_instrumenting_twice_wraps_once(traced):
    crewai, base_tool, memory = traced()
    crewai_steps.CrewAIInstrumentor().instrument(tracer_provider=TracerProvider())
    weather_crew(crewai, base_tool).kickoff()
    assert len(memory.get_finished_spans()) == 3


def test_a_step_the_package_cannot_trace_runs_as_it_would_without_the_kit(traced):
    crewai, base_tool, memory = traced()

    class Unnamed(base_tool.BaseTool):
        @property
        def name(self):
            raise RuntimeError("no name")

        @name.setter
        def name(self, value):
            pass

        def _run(self, **kwargs):
            return "ran"

    assert Unnamed("x").run(a=1) == "ran"
    assert memory.get_finished_spans() == ()
