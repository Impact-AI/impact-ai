# Compatibility

What the kit supports, what CI tests, and the policy that changes both. "Tested" on this page means a test in this
repository runs it: in CI for every change, every day the code changes, or before every release, as each section says.

## Runtimes the kit instruments

The kit supports the versions of Python and Node.js that their own projects still support.

| Runtime | Supported by the kit | End of life upstream |
|---|---|---|
| Python | 3.11 | October 2027 |
| | 3.12 | October 2028 |
| | 3.13 | October 2029 |
| | 3.14 | October 2030 |
| Node.js | 22, from 22.15 | 30 April 2027 |
| | 24 | 30 April 2028 |
| | 26 | 30 April 2029 |

* Node.js 22.15 or later; on an older Node.js the application runs uninstrumented, and the setup report says why.
  Tested on 22, 24 and 26, CommonJS and ES modules.
* Node.js means its LTS lines, which is what OpenTelemetry JavaScript supports.
* Every change runs the container tests that reproduce the Operator's injection on each version in the table
  (`make ci`): Python under uvicorn and gunicorn, Node.js as CommonJS and as ES modules.
* A version leaves in the first kit release after its upstream end of life, and the release before announces it.
* A new version joins once OpenTelemetry supports it and our tests pass. OpenTelemetry Python adds a new Python version
  no later than three months after it is stable; Python 3.15 joins the kit then.
* Java and .NET: see [Java and .NET](#java-and-net).
* AWS Lambda: a layer for Python 3.11 to 3.14 on `x86_64` and `arm64`, tested in AWS's Lambda images under their Runtime
  Interface Emulator ([`lambda/README.md`](../lambda/README.md)). The layers read the ingest key from the function's own
  Secrets Manager secret ([AWS Lambda](aws-lambda.md)).
* The key command of the AWS targets, `reporter exchange-aws`, runs from the reporter's static binaries that a release
  attaches for Linux and macOS on `amd64` and `arm64` (`reporter-<os>-<arch>`, listed in the signed `SHA256SUMS`).

## What each release carries

| Release | Chart | Images published | Python layer for AWS Lambda | Runs the relay (`forward`) |
|---|---|---|---|---|
| 0.4.3 | `impact-ai` 0.4.3 | `autoinstrumentation-python`, `autoinstrumentation-nodejs`, `autoinstrumentation-java`, `autoinstrumentation-dotnet` and `kubernetes-reporter` | archives for `x86_64` and `arm64` and their bills of materials, attached to the GitHub release | the chart can run it (`forward.enabled`, off by default) |
| 0.3.0-rc1 | `impact-ai` 0.3.0-rc1 | `autoinstrumentation-python`, `autoinstrumentation-nodejs` and `kubernetes-reporter` | none | no |

* Every image of a release is built for `linux/amd64` and `linux/arm64`, signed with cosign, and carries a signed SPDX bill
  of materials and GitHub's build provenance; the chart is signed and attested too. The chart injects the Java and .NET
  images once a release carries their digests (`images.java`, `images.dotnet`).
* The Python and Node.js libraries a release traces are the cells of its `python/qualification.json` and
  `nodejs/qualification.json`; the tables on this page are those of the latest release.
* The layer's archives are files of the GitHub release listed in its signed `SHA256SUMS`; a layer version in an AWS region
  exists only where someone published it with `scripts/publish-lambda-layer.sh`.

## AI libraries

The Python image traces a library only where its qualification proves it: `python/qualification.json`, which the image
carries. Each of its cells is one Python version, one library and one major version of it (the minor, for a library
that versions by minor: `openai-agents` 0.24), and says what happened when a workload with that library ran injected
against mock providers: it started and served; each model call arrived as one span with its provider, model and
tokens; its content arrived on the span; and for an agent framework, its agent and tool steps arrived. Each library has
a cell at the oldest series the image traced before it had a qualification and one at its newest, and a version between
them is traced:

| Library | Versions traced | Python |
|---|---|---|
| `openai` | 1 to 3 | 3.11 to 3.14 |
| `anthropic` | 0.51 to 2 | 3.11 to 3.14 |
| Amazon Bedrock, through `botocore` | 1 | 3.11 to 3.14 |
| `openai-agents` | 0.3 to 0.24 | 3.11 to 3.14 |
| `langchain` | 0.3 to 1 (1 on Python 3.14, where LangChain 0.3 does not import) | 3.11 to 3.14 |
| `langchain-core` | 0.3 to 1 | 3.11 to 3.14 |
| `langgraph` | 0.2 to 1 | 3.11 to 3.14 |
| `google-genai`, the Gemini API and Vertex AI (sync, async and streaming) | 1 to 2 | 3.11 to 3.14 |
| `agno` (agent, tool and model-call steps) | 2 to 3 | 3.11 to 3.14 |
| `llama-index-core` (agent and tool steps; the model call is the provider SDK's span) | 0.14 | 3.11 to 3.14 |
| `pydantic-ai-slim` (agent, tool and model-call steps; the package calls `Agent.instrument_all()`) | 2 | 3.11 to 3.14 |
| `google-adk`, Google's Agent Development Kit (agent, tool and model-call steps; its spans use the global tracer) | 1 to 2 | 3.11 to 3.14 |
| `agent-framework-core`, Microsoft Agent Framework (agent, tool and model-call steps; its spans use the global tracer) | 1 | 3.11 to 3.14 |
| `semantic-kernel` (agent, tool and model-call steps; its spans use the global tracer) | 1 | 3.11 to 3.14 |
| `autogen-agentchat` and `autogen-core` (agent, tool and model-call steps; their spans use the global tracer) | 0.6 to 0.7 | 3.11 to 3.14 |
| `mcp`, MCP's Python SDK (client and server spans, the trace context in the request's `_meta`; the tool step) | 2 | 3.11 to 3.14 |
| `azure-ai-inference` (chat calls; content on span events; needs `azure-core-tracing-opentelemetry`) | 1 | 3.11 to 3.14 |
| `azure-ai-agents` (agent, thread, message and run operations; the run is the model call; needs `azure-core-tracing-opentelemetry`) | 1 | 3.11 to 3.14 |
| `azure-ai-projects` (the project client and its OpenAI client's Responses calls; needs `azure-core-tracing-opentelemetry`) | 2 | 3.11 to 3.14 |
| `crewai` (crew, agent and tool steps, traced by the kit itself; the model call is the provider SDK's span) | 1 from 1.15.21 | 3.11 to 3.13 (CrewAI does not run on 3.14) |

A release inside the proven range is traced without waiting for a cell of its own; an instrumentation's own floor still
applies inside it (`openai` from 1.26.0, `anthropic` from 0.51.0, `openai-agents` from 0.3.3, `langchain` from 0.3.22 or
`langchain-core` from 0.3.49, `google-genai` from 1.32.0, `agno` from 2.0.0, `llama-index-core` from 0.14.19, `google-adk` from 1.16.0, `agent-framework-core` from 1.26.0,
`semantic-kernel` from 1.47.0, `autogen-core` from 0.6.2, `mcp` from 2.0.0, `azure-ai-inference` from 1.0.0b9, `azure-ai-agents`
from 1.1.0, `azure-ai-projects` from 2.0.0, `crewai` from 1.15.21). Any other version starts as it would without the kit for that
library (nothing of its instrumentation is loaded), the workload's other libraries stay traced, and the setup report
lists the library as untraced from its first report, with a line in `impact.setup.skipped` that says what Impact AI
traces and then what the workload runs, the way it says it of a Node.js below 22.15:

```text
openai: Impact AI traces openai 1 to 3; this workload runs openai 4.0.0
openai_agents: Impact AI traces openai-agents 0.3 to 0.24; this workload runs openai-agents 0.25.0
openai: Impact AI traces openai 1.26.0 to 3; this workload runs openai 1.20.0
```

(The name before the colon is the instrumentation's.) A library proven on some Pythons and not on the workload's reads
`Impact AI traces <library> on Python 3.11 to 3.13; this workload runs 3.14`.

LangChain, `langchain-core` and LangGraph have one instrumentation, so they are traced together, when each of them the
workload has is proven. A release that the qualification lists as excluded is not traced either. A cell that no longer
says what it did fails `make test-python-matrix`, and `make release` runs every cell before it pushes anything;
`make qualify-python` runs them again and rewrites the file. A weekly run on each library's newest release asks for a
cell when a new series passes, and for an exclusion when one fails.

Libraries that make their spans with the global OpenTelemetry tracer (Google ADK, Microsoft Agent Framework, Semantic Kernel,
AutoGen, MCP's SDK 2 and Azure's SDKs) are traced by registering the package's tracer provider globally for the workload,
and only while the application has no provider of its own: an application that sets one, in code or by hand, keeps it, its
spans for these libraries go to it as they would without the kit, and the setup report lists them as `owned by another
tracer` ([how it works](how-injection-works.md#libraries-that-use-the-global-tracer)). Azure's SDKs need
`azure-core-tracing-opentelemetry` in the workload's own environment; without it they start as they would without the kit
and the report says so. `mcp` 1 has no spans of its own and is not traced: `Impact AI traces mcp 2 and later; this workload
runs mcp 1.30.0`.

Node.js: OpenAI's SDK 4 to 7 and Anthropic's SDK 0.134 and 1.x, on Node.js 22, 24 and 26, as CommonJS and as ES modules
([`nodejs/qualification.json`](../nodejs/qualification.json)). The one combination that starts and is not traced, on
each of the three, is OpenAI's SDK 4 loaded as an ES module.

The Model Context Protocol SDK 1.10 to 1 (tested with 1.32.2) and Mastra 1.16 to 1 (`@mastra/core` with
`@mastra/observability`; tested with 1.86.0) are traced on Node.js 22, 24 and 26, as CommonJS and as ES modules (their
cells are in the same file). MCP is counted as the server's handling of a tool call; Mastra as its model call, once. Mastra
is traced where the application configured its observability: [how injection works](how-injection-works.md#nodejs-mcp-and-mastra).

These Node.js AI libraries are traced on Node.js 22, 24 and 26, as CommonJS and as ES modules, in the versions their cells
prove: the oldest and the newest release of each series is a fixture, and a release between them is traced without a cell
of its own. A model call counts once, as its innermost span (the provider's call under LangChain.js or the OpenAI Agents
SDK, the model call under an agent), and content stays off the span when the workload says so.

| Library | Traced | Tested with | Calls |
|---|---|---|---|
| Amazon Bedrock Runtime (`@aws-sdk/client-bedrock-runtime`) | 3.704.0 to 3 | 3.704.0 and 3.1178.0 | Converse, ConverseStream, InvokeModel, InvokeModelWithResponseStream |
| Amazon Bedrock Agent Runtime (`@aws-sdk/client-bedrock-agent-runtime`) | 3.701.0 to 3 | 3.701.0 and 3.1178.0 | InvokeAgent |
| LangChain.js (`@langchain/core`) | 1 | 1.0.0 and 1.5.1 | a chat model's call |
| LangGraph.js (`@langchain/langgraph`) | 1 | 1.0.0 and 1.7.5 | a graph with a model node |
| Vercel AI SDK (`ai`) | 7 | 7.0.0 and 7.0.183 | `generateText` and `streamText`, content off, `telemetry: { isEnabled: false }` (no span) |
| OpenAI Agents SDK (`@openai/agents`) | 0.4.12 or later | 0.4.12 and 0.22.0 | an agent with a tool |
| Google Gen AI SDK (`@google/genai`) | 1.0.1 to 3 | 1.0.1, 1.52.0, 2.32.0 and 3.6.1 | `generateContent` and `generateContentStream` |
| Google Agent Development Kit (`@google/adk`) | 1 to 2 | 1.0.0, 1.6.0 and 2.5.0 | an agent run |
| Mistral (`@mistralai/mistralai`) | 1.0.1 to 3 | 1.0.1, 1.15.1, 2.7.0 and 3.5.0 | chat, whole and streamed |

An OpenAI Agents SDK before 0.4.12, a Bedrock SDK before 3.704.0 (agent runtime before 3.701.0), Google's Gen AI SDK
1.0.0 and Mistral's 1.0.0 are outside the range: the workload runs as it would without the kit, and the setup report names the library and its
version.

Agent frameworks and the versions tested with them: [how injection works](how-injection-works.md#agents).

## Java and .NET

The chart injects both once a release carries their images (`images.java`, `images.dotnet`).

| Runtime | Versions | Libraries | What proves it |
|---|---|---|---|
| Java | 17, 21, 25 | OpenAI Java SDK 1.1 to 4 and Amazon Bedrock Runtime (AWS SDK for Java 2.x): span with provider, model and tokens, content as GenAI log events | `java/tests/image/test_java_genai.py`, six cells (each Java by SDK series 1 and 4), against mock providers |
| .NET | 10 (8 where the build names it, below) | Microsoft.Extensions.AI 9.5 or newer, by the kit's startup hook (Microsoft Agent Framework agents over its clients: the model calls, with content; not the agent's own span); Semantic Kernel 1.82 over its OpenAI connector (content as span events); the OpenAI .NET library 2.15 and Azure OpenAI (Azure.AI.OpenAI 2.1.0): span with model, tokens and finish reasons, no content | `dotnet/tests/image`: one cell per library on each .NET, against mock providers (`test_dotnet_chat_clients.py`, `test_dotnet_cells.py`) |

* A cell proves what it says and nothing more. A Java or .NET outside the table starts as it would without the kit.
* Spring AI is not traced: the agent's module is in no release (2.34.0, the newest, has none). LangChain4j needs a
  listener in code. Both take the coding-agent step.
* Not covered: GraalVM native images, Windows containers, .NET Framework.
* The Java cells ran natively on Java 21 (agent 2.33.1) during development; the container cells in the table run in `make ci`.
* The .NET image builds for amd64 and arm64, glibc and musl; arm64 is proved only where the tests run on arm64.
* .NET 8 reached its end of support on 2026-11-10. The kit's proofs pass on it, glibc, and the build can name it (the `PROVED`
  argument of `dotnet/Dockerfile`, `DOTNET_VERSIONS` of the proofs); the image a release publishes names .NET 10, so a service on
  .NET 8 starts as it would without the kit until the version is added.
* A model call is one span: where a library is over the OpenAI .NET library, the OpenAI library's own span under it is not
  recorded. Azure OpenAI's spans read provider `openai` and the deployment's name as the model. Health probes make no spans.
* Not traced, whatever the activity sources: a chat client the code builds outside the application's services, and Agent
  Framework's own `invoke_agent` span, which the framework records only on an agent the code wraps. Both take the coding-agent
  step, and the model call under them is traced where the OpenAI library makes it.

## Kubernetes

| | Versions |
|---|---|
| The chart installs on | 1.27 and later (`kubeVersion` in `Chart.yaml`), Linux nodes |
| Tested by CI | 1.27 and 1.37 (the end-to-end suite's Kubernetes part) and 1.34 (the whole suite), on kind, one amd64 node |
| Not tested | the versions between them, and every version after 1.37 |

* The chart installs on Kubernetes 1.27 and later. Each release is tested on Kubernetes 1.27, 1.34 and 1.37 before it
  is published, and the code it is made from every day it changes: the end-to-end suite on 1.34 and its Kubernetes
  part on 1.27 and 1.37.
* The Kubernetes project ended support for 1.34 on 27 October 2026. The versions it supports, and the cloud providers'
  extended support versions, are within the range the chart installs on; those not in the "Tested" row are not tested.
* The chart's `kubeVersion` floor is the oldest version CI tests. A version below it is refused at install.
* Helm 3.14 or later for `--reset-then-reuse-values`, and 3.18 or later for the reason of a refused token in the output
  of `helm`. The chart's render checks run with Helm 3.22, and one install of the end-to-end suite is made with Helm 4.3:
  with an install token, the same command again, and a fresh token that is refused.
* `make lint` scans the rendered chart with trivy at Kubernetes 1.27 and 1.34.

## Platforms

* The images are built for `linux/amd64` and `linux/arm64`, and every image of a release is scanned for both.
* **Tested** on kind, one node, amd64.
* **Not run yet** on Amazon EKS, Azure AKS, Google GKE or OpenShift, nor on arm64 nodes (the arm64 images are built and
  scanned). OpenShift's default security context constraint refuses the kit's fixed user IDs, so OpenShift is not
  supported.
* AKS Automatic, and AKS Safeguards in Enforce mode, are expected to deny the install and uninstall hooks (this has not
  been run): [security model](security-model.md#admission-rules-and-user-ids).
* GKE private clusters need a firewall rule for port 9443 (this has not been run on GKE):
  [security model](security-model.md#what-the-cluster-must-allow).

## Network capture

The opt-in network capture ([docs](network-capture.md)) runs on Linux amd64 and arm64 nodes with kernel 5.8 or later and BTF
(RHEL-based 8 and later from 4.18), by OBI 1.0.0. The kit tests it on kind on the kernel of its CI runner, amd64; other
platforms are what OBI's project validates, not what the kit tests.

## Overhead

An injected workload costs at most **+1.5 ms of CPU per model call, +40 MiB of memory and +2 s to start** compared with
the same workload without injection. A JVM and the CLR load more than a Python or Node.js process: for Java the budget is
**+3 ms of CPU per model call, +160 MiB and +7 s**, and for .NET **+64 MiB and +2 s** with the same +1.5 ms. `make overhead`
measures every runtime and server the images claim (Python 3.11 to 3.14 under uvicorn and gunicorn, Node.js 22, 24 and 26
under Express, Java 17, 21 and 25 on the JDK's HTTP server through the OpenAI Java SDK, .NET 10 and 8 on ASP.NET Core
through Microsoft.Extensions.AI), each calling OpenAI, and for each library that joined the traced set with cells of its
own a workload that calls it (`google-genai`, `agno`, `crewai`, `google-adk`, `mcp` and `semantic-kernel`, on Python 3.12
under uvicorn); a Java or .NET workload gets 1000 warm-up calls, its JIT compiler needs them, and a .NET workload's
calls are counted once neither side's compiler ran in them, 300 more at a time until then (a round in which that never
happened within ten windows is measured again), both sides with .NET's call-counting delay off so that it recompiles in
the warm-up, because what .NET compiles once is no cost per call: three
paired rounds each, the median of the differences held to the budget, a failing workload measured once more. On a
machine with four cores or more, as a release's, each side of a Python, Java or .NET workload runs on a core of its
own, so a start is what a pod given one core sees. `make ci`
runs a canary of two workloads; every release measures all of them before it pushes anything, in a job of its own for
each part (Python's servers, the libraries, Node.js, Java and .NET), and publishes the numbers in the chart
(`OVERHEAD.md`, and each runtime's worst in the `impact.ai/overhead` annotation of `Chart.yaml`).

A Node.js workload's memory is read after both sides have collected all their garbage, because before a collection the
reading says how far V8's heap has grown and not what the instrumentation holds: V8's young generation grows by
doubling and does not shrink on its own, and two identical plain processes differ by -22 to +23 MiB (with ten times the
calls the two readings are within 3 MiB). The raw reading is kept in the record (`memory_unsettled_mib`) beside the one
judged. Five runs in a row put the median difference at 5.5 to 7.4 MiB on Node.js 22, 6.4 to 9.9 on 24 and 6.3 to 10.8
on 26. CrewAI's Python workload is read the same way, after it collected its garbage and gave back what its allocator
held free: each request builds a crew in a thread of its own, glibc keeps what each thread freed, and over 300 calls the
process grew by 23 to 78 MiB without the kit and by 27 to 44 with it. The collection is asked for again until one gives
back less than 1 MiB, three times at most; what an exporter holds between two exports under load is in the reading
before the collection, which the record keeps.

The Node.js AI libraries above were measured with `scripts/qualify_nodejs_local.py overhead` on a host that other work was
loading (a load average of 20 to 29), three paired rounds each (seven for the second reading), the median of the differences,
on Node.js 22.23.5, 24.22.3 and 26.13.1. Start-up: -1.4 to +1.3 s (a plain run that was slower than the injected one) with every library as CommonJS and as an ES module, two
readings above +2 s on a busy host (Node.js 22, ES modules: LangGraph.js +2.6 s, Mistral +2.1 s), none in the second
reading. Memory: +4 to +12 MiB as CommonJS and +4 to +33 MiB as ES modules, except Mistral's SDK as an ES module (+39.4 to
+42.5 MiB on Node.js 22 and 24, +33 on 26), which loads about 1,400 files through the loader hook. CPU: +0.25 to +1.75 ms per
call (-0.25 to +1.75) for the Bedrock, AI SDK, Gen AI, Agent Development Kit, Mistral and LangChain.js workloads; LangGraph.js (+2.4 to
+4.5 ms) and the OpenAI Agents SDK (+2.5 ms for its call of two model calls and a tool) make five to ten spans for a call
and stand above +1.5 ms. `make overhead` in the images is the measurement that counts, and these numbers are not it.

An ES module application loads the loader hook in its own thread on Node.js 22.22.3, 24.11.1, 25.1.0 and 26.0.0 and later
(`module.registerHooks`), and on a thread of its own on earlier releases. In its own thread, the application that loads
Mistral's SDK started 1.3 s later and held 42 MiB more than without the kit (Node.js 24, three rounds); on a thread of its
own the same workload started 3.2 s later and held 114 MiB more (Node.js 22).

## Versions

Releases use [Semantic Versioning](https://semver.org) version numbers. Before 1.0, a minor release may contain
breaking changes; each is listed first in the [changelog](../CHANGELOG.md) with its upgrade step, so pin `--version`.
Any removal is announced one minor release ahead. Security fixes go into the latest release only
([SUPPORT.md](../SUPPORT.md#security-fixes)).

## How the kit stays current

Dependency updates are automated in the development repository, weekly, one pull request per ecosystem: the base images
of every Dockerfile, pinned by digest (the digest and the patch version move; a new minor or major version of an image is
a decision, not an update), the Go modules of the reporter, the npm packages of the Node.js image, the Python packages
of the development environment, and the GitHub Actions of the workflows. CI decides whether an update merges, and a fix
reaches you in the next patch release. The OpenTelemetry Operator chart is vendored and pinned by
`scripts/vendor_operator_chart.py`; the Operator and Collector images are pinned by digest.
