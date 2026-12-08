# SPDX-License-Identifier: Apache-2.0

"""The combinations of runtime and server the overhead is measured for: every one the images claim.

Python 3.11 to 3.14, each under uvicorn and gunicorn (8), and Node 22, 24 and 26 as CommonJS under Express (3), each
calling OpenAI; for each library that joined the traced set with cells of its own, a workload that calls it and only it,
in the fixture image of its cells, on Python 3.12 under uvicorn (OWN_FIXTURES: 6); Java 17, 21 and 25 on the JDK's own
HTTP server calling OpenAI through its Java SDK (3); and .NET 10 and 8 on ASP.NET Core calling OpenAI through
Microsoft.Extensions.AI (2), each with the budget of its runtime (gate.RUNTIME_GATES). 22 in all. The canary of
`make ci` is two of them, one round each; `make release` and `make overhead` run all of them.
"""

from __future__ import annotations

from dataclasses import dataclass

PYTHONS = ["3.11", "3.12", "3.13", "3.14"]
NODES = ["22", "24", "26"]


def uvicorn(module: str) -> list[str]:
    return ["uvicorn", f"{module}:app", "--host", "0.0.0.0", "--port", "8000"]  # noqa: S104


UVICORN = uvicorn("app_asgi")
GUNICORN = [
    "gunicorn", "app_wsgi:app", "--bind", "0.0.0.0:8000", "--workers", "2",  # noqa: S104
    "--worker-tmp-dir", "/dev/shm", "--no-control-socket",  # noqa: S108
]  # fmt: skip


# A Node.js workload is started the same way with and without injection: with the garbage collector exposed and a
# preload (in every fixture image, testing/apps/nodejs/src/settle.cjs) that collects all garbage on SIGUSR2. See
# harness.settle().
NODE_EXPRESS = ("node", "--expose-gc", "--require", "/src/settle.cjs", "express.cjs")
NODE_SETTLE = "USR2"
# The same signal makes CrewAI's Python workload collect its garbage and trim its allocator
# (testing/apps/app_crewai.py).
PYTHON_SETTLE = "USR2"

# The calls a workload makes, in turn, one per request.
OPENAI = ("/chat/openai",)
# The .NET fixture's call (testing/apps/dotnet/chat/Program.cs): the IChatClient the application registers, which the
# kit's startup hook wraps.
DOTNET_CHAT = ("/chat",)
JAVAS = ["17", "21", "25"]
DOTNETS = ["10.0", "8.0"]
# A JVM and the CLR compile what they run as it gets hot: on one machine a plain ASP.NET Core workload used 4.9 ms
# of CPU per call over its first 300 calls after 100 of warm-up, and the workload that is measured is the one that
# has settled. A .NET workload's window is moreover counted only once neither side's compiler ran in it
# (Combo.quiet_jit, harness.quiet_window).
JIT_WARMUP = 1000
# Both sides of a .NET workload run with .NET's call-counting delay off. .NET waits until no new method has been
# compiled for 100 ms (1 s on a single core) before it counts calls toward recompiling a method optimised, and every
# newly compiled method restarts the wait, so the recompiling came in bursts long after the warm-up: one round of .NET
# 10 still compiled 0.61 ms per model call in its tenth window of 300 calls. Without the delay a method is recompiled
# once it has been called 30 times, in the warm-up. That changes when .NET optimises, not the code it runs once it has,
# and it moves no start: the injected .NET 10 side took 2.65 times as long as the plain one to start without the delay
# and 2.69 times with it.
DOTNET_ENV = (("DOTNET_TC_CallCountingDelayMs", "0"),)
# google-genai's workload: the Gemini API and Vertex AI, sync, async and streaming (testing/apps/app_google_genai.py).
GOOGLE_GENAI = (
    "/chat/google-genai/gemini/sync",
    "/chat/google-genai/gemini/stream",
    "/chat/google-genai/vertex/async",
    "/chat/google-genai/vertex/async-stream",
)
# The libraries that joined the traced set with cells of their own (scripts/qualify_python.py, a variant whose fixture
# is named after its library): (library, its fixture's app, the calls its workload makes). Each workload asks for what
# its cells ask for, so the budget is measured with that library imported, instrumented and called.
OWN_FIXTURES = (
    ("google-genai", "app_google_genai", GOOGLE_GENAI),
    ("agno", "app_agno", ("/agent/agno",)),
    ("crewai", "app_crewai", ("/agent/crewai",)),
    ("google-adk", "app_google_adk", ("/agent/google-adk",)),
    ("mcp", "app_mcp", ("/agent/mcp",)),
    ("semantic-kernel", "app_semantic_kernel", ("/agent/semantic-kernel",)),
)


@dataclass(frozen=True)
class Combo:
    id: str
    runtime: str  # python | node | java | dotnet
    version: str  # 3.12 | 22
    server: str  # uvicorn | gunicorn | express
    command: tuple[str, ...]
    directory: str | None  # the working directory of the workload in its image, None for the image's own
    settle: str | None = None  # the signal that makes the workload collect its garbage before its memory is read
    routes: tuple[str, ...] = OPENAI  # the model calls it is asked for, in turn
    # the fixture image: fixture-app[-<fixture>]:<version> (Python), fixture-java-<fixture>:<java>-openai4 (Java)
    fixture: str = ""
    library: str | None = None  # the library it calls, where it is not the image's OpenAI
    warmup: int | None = (
        None  # warm-up calls where the default is too few: a JIT compiler needs more than an interpreter
    )
    # whether its window is counted only once neither side's JIT compiler ran in it, read from the fixture's GET /jit
    quiet_jit: bool = False
    env: tuple[tuple[str, str], ...] = ()  # the environment both sides get, the one without injection too


def all_combos() -> list[Combo]:
    combos = []
    for python in PYTHONS:
        for server, command in (("uvicorn", UVICORN), ("gunicorn", GUNICORN)):
            combos.append(Combo(f"python{python}-{server}", "python", python, server, tuple(command), None))
    for node in NODES:
        combos.append(
            Combo(f"node{node}-express", "node", node, "express", NODE_EXPRESS, "/apps/express", settle=NODE_SETTLE)
        )
    for library, app, routes in OWN_FIXTURES:
        combos.append(
            Combo(
                f"python3.12-uvicorn-{library}",
                "python",
                "3.12",
                "uvicorn",
                tuple(uvicorn(app)),
                None,
                routes=routes,
                fixture=library,
                library=library,
                # CrewAI's workload keeps freed memory in its allocator's thread arenas until it is told to give it
                # back (testing/apps/app_crewai.py): read after it has, as a Node.js workload's is
                settle=PYTHON_SETTLE if library == "crewai" else None,
            )
        )
    for java in JAVAS:
        combos.append(
            Combo(
                f"java{java}-httpserver",
                "java",
                java,
                "httpserver",
                ("java", "-cp", "/app/app.jar:/deps/*", "fixture.GenAiApp"),
                None,
                routes=OPENAI,
                warmup=JIT_WARMUP,
                fixture="genai",
                library="the OpenAI Java SDK",
            )
        )
    for dotnet in DOTNETS:
        combos.append(
            Combo(
                f"dotnet{dotnet.split('.')[0]}-aspnetcore",
                "dotnet",
                dotnet,
                "aspnetcore",
                ("dotnet", "/app/Chat.dll"),
                None,
                routes=DOTNET_CHAT,
                warmup=JIT_WARMUP,
                library="Microsoft.Extensions.AI",
                quiet_jit=True,
                env=DOTNET_ENV,
            )
        )
    return combos


# What `make ci` measures on every change: one of each runtime, one round each.
CANARY = ["python3.12-uvicorn", "node22-express"]

# The parts the overhead is measured in, each a job of its own (scripts/lib.sh builds each part's images, the group
# overhead-<part>): Python's servers, the libraries with a workload of their own, Node.js, Java and .NET.
PARTS = ("python", "libraries", "node", "java", "dotnet")


def part_of(combo: Combo) -> str:
    """The part a workload is measured in."""
    return "libraries" if combo.runtime == "python" and combo.fixture else combo.runtime
