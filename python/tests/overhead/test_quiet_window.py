# SPDX-License-Identifier: Apache-2.0

"""Which window of calls a round counts: the first, or for a .NET workload the first in which neither side's JIT
compiler ran, because what .NET compiles once, after its warm-up, is no cost per call (harness.quiet_window)."""

from __future__ import annotations

import pytest

import harness
from combos import all_combos


class Named:
    def __init__(self, name: str):
        self.name = name


SIDES = (Named("plain"), Named("injected"))


def windows(model_calls: int = 300):
    """A window function that counts its windows; each window's cgroup readings carry its number."""
    taken: list[int] = []

    def window() -> harness.Window:
        taken.append(len(taken) + 1)
        number = taken[-1]
        return {"plain": (number, 0)}, {"plain": (number, 1)}, model_calls

    return window, taken


def compile_times(monkeypatch, series: dict[str, list[float]]) -> list[str]:
    """GET /jit answering from a script per side: the runtime's compile time so far, in ms."""
    asked: list[str] = []
    readings = {name: list(values) for name, values in series.items()}

    def jit_ms(container) -> float:
        asked.append(container.name)
        return readings[container.name].pop(0)

    monkeypatch.setattr(harness, "jit_ms", jit_ms)
    return asked


def test_a_workload_whose_runtime_does_not_compile_as_it_goes_counts_its_first_window(monkeypatch):
    asked = compile_times(monkeypatch, {})
    window, taken = windows()
    counted, compiling, measured = harness.quiet_window(SIDES, window, jit=False, combo="python3.12-uvicorn")
    assert taken == [1] and measured == 1 and counted[0] == {"plain": (1, 0)}
    assert compiling == {} and asked == [], "a workload without a JIT is not asked what it compiled"


def test_a_dotnet_window_counts_once_neither_side_compiled_in_it(monkeypatch):
    # 300 model calls a window: the plain side compiled 1.8 s in the first, the injected side 30 ms (0.1 ms a call,
    # at the limit) in the second while the plain side compiled 60 ms, and both next to nothing in the third
    compile_times(
        monkeypatch,
        {
            "plain": [500.0, 2300.0, 2300.0, 2360.0, 2360.0, 2363.0],
            "injected": [700.0, 900.0, 900.0, 930.0, 930.0, 931.5],
        },
    )
    window, taken = windows()
    counted, compiling, measured = harness.quiet_window(SIDES, window, jit=True, combo="dotnet10-aspnetcore")
    assert taken == [1, 2, 3] and measured == 3
    assert counted[0] == {"plain": (3, 0)}, "the window counted is the quiet one, not the first"
    assert compiling == pytest.approx({"plain": 0.01, "injected": 0.005})


def test_the_compile_time_is_per_model_call_of_the_window(monkeypatch):
    # 60 ms over 600 model calls (an agent's call makes two): 0.1 ms a call, within the limit
    compile_times(monkeypatch, {"plain": [0.0, 60.0], "injected": [0.0, 0.0]})
    window, _ = windows(model_calls=600)
    _, compiling, measured = harness.quiet_window(SIDES, window, jit=True, combo="dotnet8-aspnetcore")
    assert measured == 1 and compiling == pytest.approx({"plain": harness.JIT_QUIET_MS, "injected": 0.0})


def test_a_workload_still_compiling_after_its_windows_is_an_error_not_a_measurement(monkeypatch):
    readings = [float(100 * n) for n in range(2 * harness.JIT_WINDOWS)]
    compile_times(monkeypatch, {"plain": readings, "injected": list(readings)})
    window, taken = windows()
    with pytest.raises(
        AssertionError, match=r"dotnet10-aspnetcore: the JIT compiler was still compiling after 10 "
    ) as error:
        harness.quiet_window(SIDES, window, jit=True, combo="dotnet10-aspnetcore", label=lambda c: f"the {c.name} side")
    assert len(taken) == harness.JIT_WINDOWS
    assert "the plain side 0.33, the injected side 0.33" in str(error.value), (
        "the sides are named, not their containers"
    )


def test_the_dotnet_workloads_count_a_quiet_window_and_recompile_in_their_warm_up():
    dotnet = {c.id for c in all_combos() if c.runtime == "dotnet"}
    assert {c.id for c in all_combos() if c.quiet_jit} == dotnet == {"dotnet10-aspnetcore", "dotnet8-aspnetcore"}
    # both sides alike, without .NET's call-counting delay; every other workload runs with its runtime's defaults
    assert {c.id: dict(c.env) for c in all_combos() if c.env} == {
        combo: {"DOTNET_TC_CallCountingDelayMs": "0"} for combo in dotnet
    }


def test_both_sides_get_the_workload_s_environment(monkeypatch):
    (combo,) = [c for c in all_combos() if c.id == "dotnet10-aspnetcore"]
    started: list[dict] = []

    class Started:
        name, port = "kit-test-side", 8000

    def start(image, **kwargs):
        started.append(kwargs["env"])
        return Started()

    monkeypatch.setattr(harness.Container, "start", staticmethod(start))
    monkeypatch.setattr(harness, "wait_for_probe", lambda container: None)
    session = object.__new__(harness.Session)
    session.combo, session.setup, session.network, session.containers = combo, harness.Setup(combo), None, []
    mock = type("Mock", (), {"internal_url": "http://mock:8080"})()
    session.start_side(mock, injected=False, volume=None, cpu=None)
    session.start_side(mock, injected=True, volume="v", cpu=None)
    assert [env["DOTNET_TC_CallCountingDelayMs"] for env in started] == ["0", "0"]
    assert "CORECLR_ENABLE_PROFILING" in started[1] and "CORECLR_ENABLE_PROFILING" not in started[0]


class Rounds:
    """A session whose rounds follow a script: a round, or StillCompiling for one whose JIT never went quiet."""

    script: list = []
    closed = 0

    def __init__(self, combo):
        self.cpus = None

    def one_round(self):
        outcome = Rounds.script.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    def close(self):
        Rounds.closed += 1


def test_a_round_whose_jit_never_went_quiet_is_measured_again_from_scratch(monkeypatch):
    still = harness.StillCompiling("dotnet10-aspnetcore: the JIT compiler was still compiling")
    Rounds.script, Rounds.closed = [still, "first", still, still, "second"], 0
    monkeypatch.setattr(harness, "Session", Rounds)
    (combo,) = [c for c in all_combos() if c.id == "dotnet10-aspnetcore"]
    rounds, machine = harness.measure(combo, 2)
    assert rounds == ["first", "second"] and Rounds.script == [] and Rounds.closed == 1
    assert machine == {"pinned": False, "cpus": None, "rounds_still_compiling": 3}, "the record says how many"


def test_a_round_still_compiling_every_time_it_is_measured_is_an_error(monkeypatch):
    still = harness.StillCompiling("dotnet10-aspnetcore: the JIT compiler was still compiling")
    Rounds.script, Rounds.closed = [still] * harness.JIT_ROUND_ATTEMPTS + ["never measured"], 0
    monkeypatch.setattr(harness, "Session", Rounds)
    (combo,) = [c for c in all_combos() if c.id == "dotnet10-aspnetcore"]
    with pytest.raises(harness.StillCompiling):
        harness.measure(combo, 1)
    assert Rounds.script == ["never measured"] and Rounds.closed == 1
