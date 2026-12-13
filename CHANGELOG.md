# Changelog

All notable changes to the chart `impact-ai` and the images it installs. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions use [Semantic Versioning](https://semver.org)
numbers. Before 1.0, a minor release may contain breaking changes: they are listed first, under **Breaking**, with the
upgrade step. A release that changes the resource definition `instrumentations.opentelemetry.io` says so; apply it as
the [chart README](chart/impact-ai/README.md#upgrade) shows.

## [Unreleased]

### Changed

- `make verify-release` first pulls the chart and each image of the release with no credentials, the way a customer
  does, names each package that refuses, and prints the SHA-256 of the chart package to pin it by. The release fails
  when one refuses.

## [0.4.3] - 2026-12-09

Zero-code tracing for AI applications now reaches beyond Kubernetes, to AWS Lambda, Amazon ECS and Fargate, and Linux
virtual machines. Model calls arrive with their prompts, tokens and answers, and agent and tool steps with them, with
nothing to change in your code or images.

- **Four ways to run it:** the Helm chart on Kubernetes, Lambda layers, an ECS and Fargate sidecar, and a Linux VM
  package ([install](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/README.md#install)).
- **Java and .NET** join Python and Node.js on Kubernetes, each with a signed image ([compatibility](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/compatibility.md)).
- **From a laptop:** `npx @impactai/setup` connects an application and ends when impact.ai has checked its first trace
  ([setup](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/setup/README.md)).
- **Any language, opt-in:** network capture traces the model calls of Go, PHP, Ruby, Rust and other workloads
  ([network capture](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/network-capture.md)).
- **More AI libraries** in every language, among them CrewAI, LlamaIndex, Pydantic AI, Google ADK, Semantic Kernel,
  Amazon Bedrock and the Vercel AI SDK ([compatibility](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/compatibility.md)).
- **Beside the tracer you have:** the kit stands down where another tracer runs, and can copy its spans to impact.ai
  ([coexistence](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/coexistence.md)).

**There is no 0.4.0, 0.4.1 or 0.4.2 to install.** Their tags exist, but their releases stopped before anything
was published; 0.4.3 is that release.

**Upgrading from 0.3.0-rc1.** Upgrade the chart in one step: the reporter needs the chart's new permission to list
Services. The old setting names keep working until 1.0 (see Deprecated). The repository moved to `Impact-AI/impact-ai`,
and GitHub redirects the old links.

**Supported.** Kubernetes 1.27 and later (CI tests 1.27, 1.34 and 1.37), Python 3.11 to 3.14, Node.js 22.15 or later
(tested on 22, 24 and 26), Java 17, 21 and 25, and .NET 10 ([compatibility](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/compatibility.md)).

### Added

- `npx @impactai/setup`: signs in, has your coding agent add the instrumentation, writes the ingest key to `.env` only
  once the agent has finished, and checks the first trace; it stops if git tracks `.env`. Node.js 22 or later ([setup](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/setup/README.md)).
- Lambda layers for Python 3.11 to 3.14 and Node.js 22 and 24, on x86_64 and arm64; they read the ingest key from your
  own Secrets Manager secret at cold start ([AWS Lambda](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/aws-lambda.md)).
- `reporter exchange-aws` makes the ingest key on your machine and keeps it in a secret in your AWS account; impact.ai
  receives only its hash ([AWS Lambda](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/aws-lambda.md)).
- Amazon ECS and Fargate: an init container and a collector sidecar that alone holds the key, as JSON, Terraform or
  CloudFormation ([ECS and Fargate](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/aws-ecs.md)).
- Linux virtual machines: a host package with the collector as a systemd service, the Python and Node.js packages and a
  launcher ([virtual machines](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/virtual-machines.md)).
- Java and .NET images, `autoinstrumentation-java` and `autoinstrumentation-dotnet`, which the chart injects with
  `inject-java` and `inject-dotnet` ([compatibility](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/compatibility.md)).
- Network capture, off unless you enable it: an OpenTelemetry eBPF Instrumentation DaemonSet for the workloads you name;
  prompts and answers only with `networkCapture.payloadCapture` ([network capture](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/network-capture.md)).
- Python: CrewAI 1, Agno 2 and 3, LlamaIndex 0.14, Pydantic AI 2, Google ADK, Microsoft Agent Framework, Semantic
  Kernel, AutoGen, MCP 2, Gemini through `google-genai`, and Azure AI Foundry ([compatibility](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/compatibility.md)).
- Python: CrewAI's crew, agent and tool steps are traced by the kit itself, in OpenTelemetry's GenAI conventions as
  the other agent frameworks are (`invoke_workflow`, `invoke_agent` named after the agent's role, `execute_tool`),
  within Python's overhead budget. An agent's task and answer and a tool's arguments and result follow the content
  setting, and nothing of a crew's own input and output is sent. A flow and an agent run on its own (`Agent.kickoff`)
  are no steps of their own: their model calls and tool runs are traced.
- Node.js: Amazon Bedrock and its agents, LangChain.js and LangGraph.js 1, the Vercel AI SDK 7, the OpenAI Agents SDK,
  Google's Gen AI SDK and ADK, Mistral, MCP and Mastra ([compatibility](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/compatibility.md)).
- .NET: Microsoft.Extensions.AI, Semantic Kernel, the OpenAI .NET library and Azure OpenAI. Java: the OpenAI Java SDK
  and Amazon Bedrock Runtime ([compatibility](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/compatibility.md)).
- User, session and use case: `user.id`, `session.id`, `gen_ai.conversation.id` and `impact.use_case` from OpenTelemetry
  baggage go on every span of the request ([how injection works](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/how-injection-works.md#business-context-user-session-and-use-case)).
- Copy to impact.ai: a workload keeps its own tracer (Datadog, Traceloop, Phoenix or OpenTelemetry); its spans reach
  that tracer's backend first and are copied to impact.ai ([coexistence](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/coexistence.md#copy-to-impactai-a-relay-in-front-of-the-tracers-own-backend)).
- The kit stands down beside LangSmith's OpenTelemetry mode, Elastic EDOT, Arize AX, Logfire for Node.js and the Impact
  SDK, so each model call is traced once ([coexistence](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/coexistence.md)).
- AI content written as OpenTelemetry log events reaches impact.ai with the same key and retries as spans.
- The inventory names each Kubernetes Service and the workloads behind it: names only, never selectors or labels
  ([what leaves the cluster](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/what-leaves-the-cluster.md)).
- `global.imageRegistry` also moves the images the Operator starts, so one value points every image at your mirror
  ([install options](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/install.md)).
- Documentation: install options with a safe first trace, how injection works, coexistence, what leaves the cluster,
  failure modes, the security model with the cryptography the kit uses, troubleshooting and compatibility ([docs](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/README.md)).
- The impact.ai release action now lives in this repository, with release tags of its own, `release-action/vX.Y.Z`
  ([release action](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/release-action/README.md)).
- The release action 1.3.0 plays a kept check that is a conversation: the customer's first message and up to two more,
  each sent after the agent answered the one before, on your own model, within eight model calls. A conversation that
  does not reach its last message is never a pass, and only its outcome and how many messages were sent reach
  impact.ai, which judges it; a release made with 1.2.0 leaves such a check not judged.
- Every release is signed: the chart, the images, the Python and Node.js Lambda layers, the Linux VM host packages and
  the reporter binaries, each image and file with its SPDX bill of materials, and a signed `SHA256SUMS` you can verify
  below. Artifact Hub shows each release's changes and images.
- For contributors: the Python and Node.js qualification cells, the overhead budget and the Lambda timings run without
  containers ([CONTRIBUTING.md](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/CONTRIBUTING.md)).

### Changed

- A Python AI library is traced only in the versions its qualification proves, every version traced before included;
  the setup report names the others.
- A model call counts once, as its innermost span, under frameworks such as LangChain.js and the OpenAI Agents SDK.
- Python: a request to a FastAPI or Starlette application arrives as its server span, without the `http receive` and
  `http send` spans of its events, which cost CPU on every request. The server span keeps the status and the headers
  the capture settings name; what goes is a span for each event: when a request's body arrived and its response
  started, each chunk of a streamed response, each message of a WebSocket connection (which is now one server span),
  a client that left in the middle (`http.disconnect`), and a response's trailers, which now follow its server span's
  end.
- The Operator injects Python, Node.js, Java and .NET, and switches off Go, Apache HTTPD and nginx.
- The cover pod skips list entries in languages this version does not inject, so a list made for a newer version still
  applies.
- The steps for a key you manage read it at a hidden prompt and pass it to `helm` on standard input
  ([install options](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/install.md)).
- The setup report also names the tool beside the package (`impact.setup.tool`, `impact.setup.exporter`,
  `impact.setup.alongside`): names only, never values.
- The repository is `Impact-AI/impact-ai` (it was `Impact-AI/impact-autoinstrumentation`), and releases are signed by
  its release workflow.
- A release is published only from a reviewed tag on main, after the end-to-end suite passed on the tagged commit.
- Each release of the kit is published as the repository's Latest release on GitHub, and a release candidate never is,
  whatever releases of the release action the repository holds.
- Each release's overhead report gives every runtime's worst figures against its own budget: Java's is +3 ms of CPU
  per model call, +160 MiB and +7 s to start as a pod given one core starts ([overhead](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/compatibility.md#overhead)).
  .NET's CPU is counted once .NET has compiled its hot code again after the warm-up, in calls in which it compiled
  nothing with or without the kit; counted so, the kit added +0.06 to +0.20 ms of CPU per model call to .NET 10 and 8
  in the kit's CI.
- Contributions are signed off under the Developer Certificate of Origin instead of a contributor agreement
  ([CONTRIBUTING.md](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/CONTRIBUTING.md)).
- Dependencies: the OpenTelemetry Python packages, the OpenTelemetry JavaScript packages 3.1.1,
  `opentelemetry-instrumentation-bedrock` 0.63.1, `@arizeai/openinference-instrumentation-openai` 4.7.1 and the
  reporter's base image.

### Deprecated

- Kit settings: `IMPACT_INGEST_ENDPOINT`, `IMPACT_INGEST_KEY_FILE` and `IMPACT_KEY_SECRET` are now `IMPACT_ENDPOINT`,
  `IMPACT_API_KEY_FILE` and `IMPACT_API_KEY_SECRET`, the names the Impact SDK reads; the reporter reads the old names
  until 1.0.
- Release action: `IMPACT_OTLP_TRACES_ENDPOINT`, `IMPACT_PRODUCT_KEY` and the `product-key` input are now
  `IMPACT_ENDPOINT` and `IMPACT_API_KEY`, read until 1.0; a job with `id-token: write` needs no key
  ([release action](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/release-action/README.md)).
- Lambda: a key in `OTEL_EXPORTER_OTLP_HEADERS` still works for trials; name a secret with `IMPACT_API_KEY_SECRET`
  instead ([AWS Lambda](https://github.com/Impact-AI/impact-ai/blob/v0.4.3/docs/aws-lambda.md)).

### Fixed

- The Node.js Lambda layer traces ES module functions again: under AWS's Node.js runtime flags its loader hook did not
  load, and nothing was traced.
- The Python payload copies its packages instead of linking them from the build cache.
- From 1.3.0, each release of the release action carries its licence, Apache-2.0, in `release-action/LICENSE`: its
  file is that folder alone, and held none.

### Security

- Python telemetry export requires TLS 1.2 or newer, even where system defaults allow older protocols.

## [0.3.0-rc1] - 2026-11-05

### Breaking

- The chart is named `impact-ai` (it was `cluster-kit`), and the images are published as `autoinstrumentation-python`,
  `autoinstrumentation-nodejs` and `kubernetes-reporter` under `ghcr.io/impact-ai`. Earlier versions used other names.

### Added

- Install with a one-time install token: a pre-install hook trades it inside the cluster for the cluster's own ingest
  key, so no key is copied, pasted or kept in a Helm value. A refused token prints Impact AI's reason with Helm 3.18 or
  later.
- Automatic coverage: the cover pod adds the injection annotation to new pods of the workloads Impact AI lists, at
  their next rollout. Its webhook has its own timeout of 2 seconds and fails open; it is off behind an image mirror
  unless asked for.
- Node.js workloads that call OpenAI or Anthropic are traced, on Node.js 22, 24 and 26, as CommonJS and as ES modules
  where the qualification proves them.
- The reporter reports why the pods of an automatically covered workload do not start (`stall`).
- Releases are signed with cosign by the release workflow's identity, with signed SPDX SBOMs and build provenance;
  `make verify-release` checks them the way a customer does.
- `SECURITY.md` and `SUPPORT.md`.

### Changed

- The gateway runs the OpenTelemetry Collector's core distribution (`otelcol`) instead of contrib.
- The Operator runs with a narrow role written by the chart; the upstream chart's role is not used.
- Uninstall is five steps: the pre-delete hook stops the reporter and the cover pod, sends a final notice and deletes
  the key Secret; the marks on pods come off in a step of the uninstall command, under the user's own rights, so no
  role of the kit writes to pods.
- A covered Node.js process holds at most 16 MiB of unsent spans and waits at most 5 seconds for the gateway at exit.

## [0.2.1] - 2026-11-04

### Added

- Python 3.14.
- Every image carries the license and notice files of everything it bundles, generated by the build.

### Changed

- The kit is licensed under Apache-2.0.
- A build fails on a fixable CRITICAL or HIGH vulnerability in an image, and on an internal detail in the source, the
  chart or an image. A release checks and scans before anything is pushed.

## [0.2.0] - 2026-11-03

### Added

- Agents are traced as agents: the OpenAI Agents SDK, LangChain and LangGraph, with the agent step, each tool step and
  each model call in one trace.
- The setup report lists the AI libraries and agent frameworks a workload has (`impact.setup.frameworks`) and those the
  image does not trace (`impact.setup.untraced`).

### Changed

- Reinstalling with a new key restarts the gateway and the reporter, so the cluster reports again at once.

## [0.1.0] - 2026-11-03

### Added

- The cluster kit: one Helm release with the OpenTelemetry Operator, the Python instrumentation image, a gateway
  collector and a names-only reporter.
- Python workloads that call OpenAI, Anthropic or Amazon Bedrock (Converse) are covered with one annotation, with no
  code change and no new image.
- The reporter sends the cluster's workloads by name, never by value, every 5 minutes, and a final notice when the kit
  is uninstalled.
- The package stands down when the workload already has a tracer, and the webhook fails open.
- Optional cloud identity values for spans and the inventory.
