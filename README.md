# Impact AI tools

[![ci](https://github.com/Impact-AI/impact-ai/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Impact-AI/impact-ai/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Impact-AI/impact-ai/badge)](https://scorecard.dev/viewer/?uri=github.com/Impact-AI/impact-ai)
[![release](https://img.shields.io/github/v/release/Impact-AI/impact-ai)](https://github.com/Impact-AI/impact-ai/releases)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Everything you install to get your AI applications' traces into Impact AI, without cloning anything:

| Tool | What it does | You install it as |
|---|---|---|
| **Zero-code kit** | Instruments the AI calls of your workloads at process start: no code change, no new image | a Helm chart (Kubernetes), a Lambda layer, a sidecar (ECS and Fargate) or an installer (virtual machines) |
| **Release action** | Releases an agent or an application from GitHub Actions and confirms each release to Impact AI | `uses: Impact-AI/impact-ai/release-action@<commit>` in your workflow ([release-action/](release-action/README.md)) |
| **Impact SDK** | Traces in your code: your own steps and context, beside the libraries it instruments | `pip install impact` (Python 3.11+) or `npm install impact-ai` (Node.js 22.15+) |

The starter you clone, **Agent on Azure**, is a repository of its own: [Impact-AI/foundry-agents](https://github.com/Impact-AI/foundry-agents).

**Prompts and answers are captured by default.** A covered workload's model-call spans carry the prompt, the answer, and
the arguments and results of tool calls. Set `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=NO_CONTENT` on a
workload to send none of it ([your data](#your-data)).

## Choose your route

**Start with the zero-code kit.** Use the SDK in a workload where you want more than the libraries show: there it takes
the kit's place, because the kit stands down in any process that already has a tracer, the SDK included
([coexistence](docs/coexistence.md)). If a workload already has a tracer, or your cloud already keeps its traces, keep
it: Impact AI reads from it instead. The routes combine across your workloads, and nothing is traced twice.

| | Zero-code kit | Impact SDK | Your cloud's monitoring | The tool you already run |
|---|---|---|---|---|
| **How it works** | Loads OpenTelemetry instrumentation into the process when it starts | A package you import, with one setup call | Impact AI reads what your cloud keeps, through a read-only connection with no key | Your tracer stays; Impact AI gets a copy of its AI spans, or imports them |
| **Code change** | None | A few lines | None | None |
| **What arrives** | Each model call with its model, tokens, prompt and answer; agent and tool steps of the frameworks listed below | Each model call and agent and tool step of the libraries it covers, which differ from the kit's ([AI libraries](#ai-libraries)), plus spans of your own functions and the attributes you set | Azure: Application Insights traces. AWS: X-Ray and Application Signals spans (no content). Google Cloud: models, callers and call volume, no spans | What the tool's data holds, from model and tokens up to full content ([fidelity](#already-running-another-tool)) |
| **Where** | Kubernetes, AWS Lambda, Amazon ECS and Fargate, Linux virtual machines; Go and other languages on Kubernetes through network capture | Anywhere your Python or Node.js code runs | Azure, AWS, Google Cloud | Wherever the tool runs |
| **Use it when** | You want coverage now, across every AI workload, without touching code | You need your own steps traced, run where the kit doesn't, or use a library only the SDK covers | Your app already reports to your cloud and you want no new agent | You keep Datadog, New Relic, Dynatrace, LangSmith or another OpenTelemetry tool |

Every route needs an Impact AI product. Impact AI then shows the exact command or snippet with your values filled in.
The kit takes a one-time install token and makes its own key; the SDK takes your product's ingest key, kept in your
application's secret store; cloud connections and imports take no Impact AI key at all.

## Install

**Kubernetes.** One release per cluster:

```sh
helm upgrade --install impact-ai oci://ghcr.io/impact-ai/charts/impact-ai --version <version> \
  --namespace impact-ai --create-namespace --wait \
  --set-string product.id=<product> \
  --set-string ingest.endpoint=<ingest origin, no path> \
  --set-string cluster.name=<name> \
  --set-string install.token=<one-time install token>
```

The token is valid for 15 minutes and for one use; the cluster trades it for its own ingest key. Without a token (GitOps,
a key you manage): [install options](docs/install.md). What the chart installs, and what it costs: [chart
README](chart/impact-ai/README.md#what-it-installs).

**AWS Lambda.** Add the layer for your runtime and set `AWS_LAMBDA_EXEC_WRAPPER=/opt/impact-ai-instrument`:
[AWS Lambda](docs/aws-lambda.md).

**Amazon ECS and Fargate.** A collector sidecar and the language agent, added to your task definition:
[Amazon ECS and Fargate](docs/aws-ecs.md).

**Linux virtual machines.** An installer that runs the collector as a service and starts your service through the
kit's launcher: [virtual machines](docs/virtual-machines.md).

**Azure Container Apps, App Service and Functions.** Where Application Insights already holds your traces, connect Azure;
elsewhere use the kit's images: [Azure](docs/azure.md).

**The SDK.** Set `IMPACT_ENDPOINT` (your product's OTLP traces URL) and `IMPACT_API_KEY` (its ingest key), then
initialize before you construct your model clients:

```python
import impact
impact.init()
```

```js
import * as impact from 'impact-ai';
await impact.init();
```

Every option: [PyPI](https://pypi.org/project/impact/), [npm](https://www.npmjs.com/package/impact-ai).

**The release action.** [release-action/README.md](release-action/README.md).

## Coverage

What each route traces, by language, library and runtime. The kit traces a library version only where a test in this
repository proves it; any other version runs exactly as it would without the kit, and Impact AI's setup report says
which library went untraced and why ([compatibility](docs/compatibility.md)).

### Languages

| | Python | Node.js | Java | .NET | Go and other languages |
|---|---|---|---|---|---|
| Kit on Kubernetes | 3.11 to 3.14 | 22.15+, 24, 26 | 17, 21, 25 | 10 | network capture |
| Kit on AWS Lambda | 3.11 to 3.14 | 22, 24 | | | |
| Kit on Amazon ECS, AWS Fargate and Linux virtual machines | 3.11 to 3.14 | 22.15+, 24, 26 | | | |
| Impact SDK | 3.11+ | 22.15+ | | | |

Network capture sees a call's model and tokens on the wire (and its content, if you allow it), never the agent's steps.
It runs on Linux nodes with kernel 5.8 or later and needs privileges you turn on per workload
([network capture](docs/network-capture.md)).

### AI libraries

✓ traced. Numbers are the version ranges the cells prove; [compatibility](docs/compatibility.md) has every cell.

| Library | Kit, Python | Kit, Node.js | Kit, Java and .NET | SDK, Python | SDK, Node.js |
|---|---|---|---|---|---|
| OpenAI | ✓ 1 to 3 | ✓ 4 to 7 | ✓ OpenAI Java 1 and 4; OpenAI .NET 2 | ✓ | ✓ |
| OpenAI Agents | ✓ 0.3 to 0.24 | ✓ 0.4.12+ | | ✓ | ✓ |
| Anthropic | ✓ 0.51 to 2 | ✓ 0.134, 1 | | ✓ | ✓ |
| Amazon Bedrock | ✓ | ✓ Runtime and Agent Runtime, 3.704+ | ✓ Java Bedrock Runtime | ✓ | ✓ |
| Google Gen AI (Gemini, Vertex AI) | ✓ 1 to 2 | ✓ 1 to 3 | | ✓ | ✓ |
| Google ADK | ✓ 1.16 to 2 | ✓ 1 to 2 | | ✓ | ✓ |
| Azure OpenAI | ✓ through OpenAI | | ✓ .NET (Azure.AI.OpenAI 2) | ✓ through OpenAI | ✓ through OpenAI |
| Azure AI Foundry (`azure-ai-inference`, `-agents`, `-projects`) | ✓ 1, 1, 2 | | | | |
| LangChain, LangGraph | ✓ 0.3 to 1 | ✓ 1 | | ✓ | ✓ |
| LlamaIndex | ✓ 0.14 | | | ✓ | |
| Vercel AI SDK | | ✓ 7 | | | ✓ |
| Mastra | | ✓ with its observability on | | | ✓ |
| MCP clients and servers | ✓ 2 | ✓ 1 | | ✓ | ✓ |
| Microsoft Agent Framework | ✓ 1.26+ | | model calls only, .NET | ✓ | |
| Semantic Kernel | ✓ 1.47+ | | ✓ .NET 1.82 | | |
| Microsoft.Extensions.AI | | | ✓ .NET | | |
| Pydantic AI | ✓ 2 | | | ✓ | |
| Agno | ✓ 2 to 3 | | | ✓ | |
| CrewAI | ✓ 1.15.21+ (Python 3.11 to 3.13) | | | | |
| AutoGen | ✓ 0.6.2 to 0.7 | | | | |
| Mistral | | ✓ 1 to 3 | | | |

Not traced yet, and named as such by the setup report: OpenAI's Realtime API, MCP's Python SDK 1, Pydantic AI 1, Spring
AI and LangChain4j. The Impact SDK covers OpenAI's Realtime API in Python and Node.js.

### Runtimes

| Where your AI runs | Zero-code | In code |
|---|---|---|
| Kubernetes (EKS, AKS, GKE, any 1.27+) | The chart | SDK |
| AWS Lambda | The layer for Python or Node.js | SDK |
| Amazon ECS, AWS Fargate | A collector sidecar and the Python or Node.js package, added to your task definition | SDK |
| Linux virtual machines | The host package: a collector service and a launcher for Python and Node.js services | SDK |
| Azure Container Apps, App Service, Functions | Your Application Insights, read through the Azure connection; or the kit's images ([Azure](docs/azure.md)) | SDK |
| Google Cloud Run, anywhere else | | SDK |

## Already running another tool

Keep it. Impact AI gets the same workload's AI spans without changing what your tool receives, and Cover your AI shows
each workload's tool, the route and the fidelity it reaches.

| You run | How Impact AI gets the AI spans | What you change |
|---|---|---|
| An OpenTelemetry tool: Traceloop (OpenLLMetry), Arize Phoenix, Honeycomb, Elastic EDOT, Grafana Alloy, Splunk, or your own OTLP exporter | The kit's gateway forwards to your tool first and copies after | Turn on **Copy to Impact AI** for the workload; its exporter address moves to the gateway at its next rollout |
| Datadog | A relay in front of your Datadog Agent passes every request on unchanged and decodes a copy; or an import of LLM Observability spans | Copy to Impact AI; or a read-only Datadog token for the import |
| New Relic | Copy at the exporter for New Relic's OTLP users; an import through NerdGraph for its APM agents | Copy to Impact AI; or a read-only user key |
| Dynatrace | Copy at the exporter for OpenTelemetry; network capture or an import of spans for OneAgent | Copy to Impact AI; or a read-only token |
| LangSmith | Runs alongside in its default mode; copy at the exporter in its OpenTelemetry mode; or an import | Nothing; or Copy to Impact AI; or a read-only key |
| AWS Application Signals, X-Ray, AgentCore | Read from your AWS account through the read-only connection | Connect your AWS account |
| Azure Application Insights | Read from your Azure subscription through the read-only connection | Connect Azure |

Fidelity is one of four, shown per workload: **Full** (model, tokens, content, agent and tool steps), **No content**,
**Calls only** (model and tokens), **Cloud only** (callers and volume). Your tool's data decides the ceiling: Datadog
APM traces alone reach Calls only, and with LLM Observability on, Full.

## Your data

* **Content is captured by default** on a covered workload: prompts, answers, and tool arguments and results. Set
  `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=NO_CONTENT` on a workload to send none of it. Your product's
  content mode in Impact AI decides what is kept.
* The kit sends spans and names, never values: workload, image and environment variable names, never their values or
  your secrets. Every field: [what leaves the cluster](docs/what-leaves-the-cluster.md).
* Nothing is privileged except network capture, which you turn on per workload. Every webhook fails open: a workload
  starts uninstrumented rather than wait for the kit ([failure modes](docs/failure-modes.md),
  [security model](docs/security-model.md)).
* Your other tool's keys pass through the gateway in memory and are never stored or logged.

## Versions and support

| Tool | Version line | Tags | Verify |
|---|---|---|---|
| Kit (chart, images, layers, installers) | Semantic Versioning; before 1.0 a minor release may break, listed first in the [changelog](CHANGELOG.md) | `v<version>` | cosign signatures, SBOMs and provenance on every artifact ([verify](chart/impact-ai/README.md#verify-what-you-install)) |
| Release action | Semantic Versioning; pin a full commit, Dependabot proposes updates | `release-action/v<version>` | [release-action/](release-action/README.md) |
| Impact SDK | Its own, on PyPI and npm | | the package registries' provenance |

The chart and the images `autoinstrumentation-python`, `autoinstrumentation-nodejs`, `autoinstrumentation-java`,
`autoinstrumentation-dotnet` and `kubernetes-reporter` are signed with cosign by the release workflow's identity, with signed SBOMs and GitHub build provenance; each GitHub release
carries `SHA256SUMS` with its signature, and its notes give the command that checks them
([verify what you install](chart/impact-ai/README.md#verify-what-you-install)).

A runtime version leaves in the first release after its upstream end of life, announced one release ahead. Security fixes
go into the latest release only ([SUPPORT.md](SUPPORT.md#security-fixes)).

## Documentation

* [Install options](docs/install.md), [how injection works](docs/how-injection-works.md),
  [network capture](docs/network-capture.md)
* Outside Kubernetes: [AWS Lambda](docs/aws-lambda.md), [Amazon ECS and Fargate](docs/aws-ecs.md),
  [virtual machines](docs/virtual-machines.md), [Azure](docs/azure.md)
* [Coexistence and stand-down](docs/coexistence.md), [what leaves the cluster](docs/what-leaves-the-cluster.md),
  [failure modes](docs/failure-modes.md), [security model](docs/security-model.md)
* [Compatibility](docs/compatibility.md), [troubleshooting](docs/troubleshooting.md)
* [Changelog](CHANGELOG.md) and [how a release is made](RELEASING.md)

## Support, security and contributing

* Bugs and questions: [SUPPORT.md](SUPPORT.md). Vulnerabilities: [SECURITY.md](SECURITY.md), never a public issue.
* Issues and pull requests are welcome; sign off your commits (DCO). How the tools are built and tested:
  [CONTRIBUTING.md](CONTRIBUTING.md). [Code of conduct](CODE_OF_CONDUCT.md).

## License

Apache License 2.0: see [LICENSE](LICENSE) and [NOTICE](NOTICE). Every image and layer carries both in `/licenses`,
with the license and notice files of everything it bundles.
