# Changelog

All notable changes to the chart `impact-ai` and the images it installs. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions use [Semantic Versioning](https://semver.org)
numbers. Before 1.0, a minor release may contain breaking changes: they are listed first, under **Breaking**, with the
upgrade step. A release that changes the resource definition `instrumentations.opentelemetry.io` says so; apply it as
the [chart README](chart/impact-ai/README.md#upgrade) shows.

## [Unreleased]

## [0.4.0] - 2026-12-06

Trace the AI calls your workloads already make, without changing their code or images: with the Helm chart on
Kubernetes, a Lambda layer on AWS Lambda, a sidecar on Amazon ECS and Fargate, and an installer on Linux virtual
machines, and through network capture for Go and other languages on Kubernetes. Each model call arrives with its model,
tokens, prompt and answer, and the agent and tool steps of the frameworks the README lists. `npx @impactai/setup`
connects an application on a developer's computer, and the release action confirms each release to Impact AI.

This is the first release after 0.3.0-rc1: what was prepared as 0.3.0 is in it, and nothing is published as 0.3.0.

### Added

- The setup command, `npx @impactai/setup` (folder `setup/`), connects an application on a developer's computer from its
  folder: it signs in through the browser, writes one ingest key to `.env` (and `.env` to `.gitignore`), hands one task
  to the coding agent installed there (Claude Code, Codex, or Cursor's agent through the Grok Build CLI) with the narrowest
  permissions that let it edit files and install packages, runs the application once, and ends when impact.ai has
  received and checked its first trace. The key never reaches the terminal, the agent's task or a commit, and an agent
  that commits fails the setup. Exit codes: 0 checked, 3 set up without a checked trace, 1 failed, 2 usage. Node.js 22
  or later, no dependencies. The release publishes it to npm as `@impactai/setup` at the release's version, with npm's
  trusted publishing and provenance; a pre-release goes to the dist-tag `next`.
- The reporter sends each Kubernetes Service that has a selector, with the Deployments, StatefulSets and DaemonSets
  behind it, in a new `services` field of the inventory: names only (namespace, name, and the kind and name of up to 20
  workloads for each of up to 5,000 Services), never the selector or labels. Its ClusterRole gains `list` on
  `services`; upgrade the chart so the role and the reporter come together.
- Copy to impact.ai works from Cover your AI for a workload that keeps its own tracer: with `forward.copy.enabled` the cover
  pod reads the `copy` entries of the `impact.cover.v2` list and, at the workload's next rollout, points Datadog's agent
  address, Traceloop's, Phoenix's or OpenTelemetry's exporter setting at the gateway, which makes its routes in one Secret and
  forwards to the original address first. The reporter says it applies copy and reports exporter settings by source and the
  pods that point at the gateway. The uninstall script stops while a pod still points at the gateway.
- Python: Agno 2 and 3, LlamaIndex 0.14 (`llama-index-core` from 0.14.19) and Pydantic AI 2 are traced where their
  qualification cells pass (Python 3.11 to 3.14): agent, tool and model-call steps with content on the span. Agno and
  LlamaIndex use OpenTelemetry's GenAI packages. Pydantic AI traces itself once the package makes the library's one
  documented call, `Agent.instrument_all()`, when the application imports it; an application that chose its own default
  or `instrument=False` keeps it. Pydantic AI's content switch, `include_content`, follows the content setting.
- Python: CrewAI 1 (`crewai` from 1.15.21) is traced by OpenInference's package where its cells pass (Python 3.11 to 3.13;
  CrewAI does not run on 3.14, so a workload there starts without the kit for CrewAI): crew, agent, task and tool steps,
  with the OpenAI SDK's span for each model call. `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=NO_CONTENT` also sets
  OpenInference's `OPENINFERENCE_HIDE_INPUTS` and `OPENINFERENCE_HIDE_OUTPUTS` to `true` unless the workload set them, and
  CrewAI's spans then leave the workload with their names and ids only. The
  OpenAI Realtime API stays untraced: the one upstream package that traces it covers only the older beta client and
  would trace chat completions twice.
- The qualification counts a model call once, as its innermost span, when a framework wraps a traced provider SDK.
- Python: libraries that make their spans with the global OpenTelemetry tracer are traced where their cells pass (Python
  3.11 to 3.14): Google's Agent Development Kit (`google-adk` 1.16 and later), Microsoft Agent Framework
  (`agent-framework-core` 1.26 and later), Semantic Kernel (1.47 and later), AutoGen (`autogen-agentchat` and
  `autogen-core` 0.6.2 and later), MCP's Python SDK 2 (client and server spans, with the trace context in the request's
  `_meta`), and Azure AI Foundry's `azure-ai-inference`, `azure-ai-agents` and `azure-ai-projects` 2, which trace through
  azure-core's OpenTelemetry plugin (the workload needs `azure-core-tracing-opentelemetry`; without it the report says so).
  For a workload that has one of them, and only while the application has no tracer provider of its own, the package
  registers its provider globally, behind a stand-in that does not use OpenTelemetry's set-once: a provider the
  application sets later, in code or by hand, replaces it and receives those libraries' spans as it would without the kit,
  the package's spans for them stop, and the setup report says "owned by another tracer". A workload without such a
  library keeps OpenTelemetry's own default as its global provider. Where a library has a switch of its own, the package
  sets it from the content setting and never over the application's (`ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS`,
  `ENABLE_SENSITIVE_DATA`, `SEMANTICKERNEL_EXPERIMENTAL_GENAI_*`, `AZURE_TRACING_GEN_AI_CONTENT_RECORDING_ENABLED`).
  `mcp` 1 has no spans of its own and is not traced.
- `scripts/qualify_python_local.py` runs the Python qualification's cells without a container engine, for developing a
  cell ([CONTRIBUTING.md](CONTRIBUTING.md)); the mock answers a Gemini tool-call round and Azure AI Agents' routes.
- Node.js: the Model Context Protocol SDK (client and server, under CommonJS and as ES modules) is traced by hooking
  the SDK's files by name, since CommonJS cannot resolve the package; the trace context crosses its transports. Mastra
  is traced through an exporter the preload registers with the application's own observability. Their cells are in
  `nodejs/qualification.json`, and the Node.js matrix counts a model call once, as its innermost span.
- The Node.js preload stands down beside the AI SDK's own OpenTelemetry integration (`@ai-sdk/otel`), Mastra's exporters
  for other tools and Braintrust's trace processor for the OpenAI Agents SDK, and reports a hook that threw inside the
  application (library and exception type, never the message) in `impact.setup.skipped`.
- The Impact AI release action, in the folder `release-action/`: this repository is now its one source (it was published
  from another repository as `impact-ai-release-action`). Its releases have tags of their own, `release-action/vX.Y.Z`,
  so that a repository that pins the action sees only its releases; the kit's tags and the chart are unchanged.
  An action tag never shares a commit with a kit tag, so that Dependabot reads each pin's version correctly, and the
  action's README says what it does for an agent and for an application, its inputs and outputs, permissions, pin and
  verification. Its tests now cover the action's steps for each kind, mode and environment, and run on Node.js 26.
- A Node.js layer for AWS Lambda (Node.js 22 and 24, x86_64 and arm64) beside the Python layer, with the same wrapper
  setting, a bounded send at the end of each invocation, an SBOM and a size report (`make lambda-layers`).
- The change that covers an Amazon ECS or Fargate service: an init container, the kit's collector as a sidecar that alone
  holds the ingest key, and the application's start settings, written for JSON, Terraform and CloudFormation from one
  manifest (`scripts/render_ecs.py`).
- A host package for Linux virtual machines: the collector as a systemd service, the Python and Node.js packages, an
  installer and a launcher (`scripts/build_host_package.py`).
- `reporter exchange-aws`, the install command of the AWS targets: it makes one Secrets Manager secret in your account,
  makes the ingest key on your machine and sends Impact AI only its hash; `reporter fetch-key` reads it back with an
  instance profile.
- Documentation for AWS Lambda, ECS and Fargate, virtual machines and Azure.
- Network capture, opt-in and off in every install: an OpenTelemetry eBPF Instrumentation (OBI) 1.0.0 DaemonSet for the
  workloads you name (`networkCapture.enabled`, `networkCapture.workloads`), so that Go, PHP, Ruby, Rust and other
  workloads without a library route appear with their calls to AI providers, at the level Calls only. A filter in the
  pod, `reporter capture`, keeps only model calls of the chosen workloads and an allowlist of their attributes before they
  go to the gateway; prompts and answers are kept only with `networkCapture.payloadCapture` and are marked as seen on the
  network. Six capabilities, never `SYS_ADMIN`, and a namespace that admits host PID: [network capture](docs/network-capture.md).
- The user, session and use case an application sets: the Python and Node.js packages copy `user.id`, `session.id`,
  `gen_ai.conversation.id` and `impact.use_case` from the request's OpenTelemetry baggage onto every span of that
  request, model calls included. Values a caller sends in its `baggage` header are left out unless the pod trusts
  its callers (`impact.ai/trust-caller-baggage: "true"`).
- AI content written as OpenTelemetry log events: the gateway forwards log events to `<ingest.endpoint>/v1/logs` with
  the same key, retries and cluster attributes as spans, in a queue of its own.
- `global.imageRegistry` also covers the images the Operator names in its arguments (`--collector-image` and the like),
  so one value moves every image to a mirror.
- The steps for giving the ingest key yourself read it at a prompt that shows nothing and hand it to `helm` on
  standard input.
- The cover pod skips list entries in a language this version does not inject and counts them in its log, so a list
  made for a newer version still covers what this one can.
- A Java image, `autoinstrumentation-java` (the OpenTelemetry Java agent, unchanged, inside a launcher that stands down
  beside another agent), built and tested on Java 17, 21 and 25, with cells for the OpenAI Java SDK and Amazon Bedrock
  Runtime, and published with this release, signed, with a signed SPDX bill of materials for each platform and build
  provenance like the Python and Node.js images.
- The chart injects Java and .NET (`inject-java`, `inject-dotnet`) once a release carries their images, and automatic
  coverage can list `java` and `dotnet` workloads (with `otel-dotnet-auto-runtime` for Alpine); the uninstall takes
  their annotations off.
- Stand-down beside LangSmith's OpenTelemetry mode, Elastic's EDOT, Arize AX, Phoenix's Node.js package and Logfire for
  Node.js, and beside Impact AI's own SDK (`impact` on PyPI, `impact-ai` and `@impact-ai/sdk` on npm), so that an
  application that uses the SDK has its model calls traced once. LangSmith's default tracing runs beside the package
  and receives the same runs.
- The reporter has a `forward` command that relays a workload's spans to its own tracer's backend first and copies them
  to Impact AI, with decoders for Datadog, New Relic and Zipkin payloads. The chart runs it when asked
  (`forward.enabled`, off by default): a route for each switched tracer address, two replicas at least with a
  disruption budget, the original addresses in one Secret, no ingest key and no Kubernetes permission; a workload is
  switched by pointing its tracer's address at the route's Service port
  ([coexistence](docs/coexistence.md#copy-to-impactai-a-relay-in-front-of-the-tracers-own-backend)).
- Documentation pages under `docs/`: install options, how injection works, coexistence, what leaves the cluster, failure
  modes, security model, troubleshooting and compatibility. `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md` and issue forms.
- Each release is a GitHub release: its notes from this changelog, and as its files the chart package, the SBOM of each
  image and platform, `LICENSE`, `NOTICE`, and `SHA256SUMS` of them with its cosign signature and build provenance.
- The chart carries what Artifact Hub shows of a release: an icon, its links, the version's changes and its images by
  digest.
- A Lambda layer for Python functions (`lambda/README.md`): one change to a function traces it as the image traces a
  workload, its handler wrapped, what it holds sent at the end of each invocation within a bounded wait, standing down
  beside another tracer's wrapper and failing open; tested in AWS's Lambda images for Python 3.11 to 3.14, with its
  cold-start cost measured. The release builds it for `x86_64` and `arm64` and attaches the archives and their bills of
  materials to the GitHub release, listed in the signed `SHA256SUMS`. Publishing layer versions to AWS regions is a
  step of its own that needs an AWS account: `scripts/publish-lambda-layer.sh` checks the signature and the checksums
  first and shows what it would do until `--apply`.
- Gemini, through Google's `google-genai` SDK 1 to 2: the Gemini API and Vertex AI, sync, async and streaming, as
  `generate_content` spans with prompt and answer, model and tokens, proven on Python 3.11 to 3.14 by cells of the
  qualification, with a workload of its own in the overhead measurement.
- A .NET image, `autoinstrumentation-dotnet`, built, tested and published with this release, signed, with a signed SPDX
  bill of materials for each platform and build provenance: the OpenTelemetry .NET automatic instrumentation in the
  Operator's layout with a startup hook of the kit's that traces Microsoft.Extensions.AI chat clients without code,
  stands down beside another tracer and fails open, proved on .NET 10, glibc and musl; a .NET 8 service starts and
  serves without being traced (`dotnet/README.md`). The chart injects it (`inject-dotnet`) once a release
  carries its digest (`images.dotnet`).
- `make release` builds the Lambda layer, and `scripts/stamp_chart.py`, `scripts/verify-release.sh` and the release
  notes know the Java and .NET images: a chart made before an image has no digest for it, and `make verify-release`
  skips what a release did not publish.
- .NET: Semantic Kernel (1.82, its OpenAI connector), the OpenAI .NET library (2.15) and Azure OpenAI (Azure.AI.OpenAI 2.1.0)
  are traced where their cells pass, on .NET 10 and .NET 8, beside Microsoft.Extensions.AI: model, tokens and finish
  reasons, with content for Semantic Kernel as span events. A model call is one span, whichever library calls the OpenAI
  library under it, and health probes make no spans. Microsoft Agent Framework agents have their model calls traced, not
  their own span.
- The .NET image carries what the Operator's environment names (`AdditionalDeps` and `store`, which the agent's zip no longer
  holds), so that a service on .NET 8 starts with the agent stopped and is traced where the build names it. It also carries
  `/licenses` (the kit's, the agent's and those of every package it bundles), its version and OCI labels, and the agent's
  other instrumentations, metrics and logs are off: request roots, HTTP calls and AI, as the Python image.
- The overhead measurement covers Java 17, 21 and 25 and .NET 10 and 8, each against its own budget (+64 MiB and +3 s on the
  JVM, +64 MiB and +2 s on .NET, +1.5 ms of CPU per model call for every runtime).
- The Lambda layers (Python and Node.js) read the ingest key at cold start from your own Secrets Manager secret, which the
  function names with `IMPACT_API_KEY_SECRET` (its name or ARN): the key is held in the process and is in no environment
  variable, log line or setup report, the read is signed with the function role's credentials and bounded to two seconds,
  and a secret that cannot be read leaves the function running, its spans refused with 401. A function's change no longer
  carries the key in `OTEL_EXPORTER_OTLP_HEADERS` (still honoured when no secret is named, for trials).
- The release attaches the reporter as static binaries, `reporter-linux-amd64`, `reporter-linux-arm64`,
  `reporter-darwin-amd64` and `reporter-darwin-arm64`, listed in the signed `SHA256SUMS`: the key command of the AWS
  targets downloads the one for your machine, checks it and runs `reporter exchange-aws` (`docs/aws-lambda.md`,
  `docs/aws-ecs.md`, `docs/virtual-machines.md`). `scripts/verify-release.sh` checks them with `VERIFY_RELEASE_FILES=1`.
- `scripts/lambda_timings.py` measures Node.js functions as well as Python ones (`--runtime nodejs`), can also take the
  function's key from a secret on Lambda itself (`--secret-arn`), and has a `local` mode for Node.js that needs no container
  and no AWS. `scripts/validate_ecs_iac.py` runs `cfn-lint` and `terraform` over the infrastructure code
  `scripts/render_ecs.py` writes.
- Node.js: Amazon Bedrock Runtime (Converse, ConverseStream, InvokeModel and InvokeModelWithResponseStream, 3.704 to 3) and
  its agent runtime (InvokeAgent, 3.701 to 3), LangChain.js and LangGraph.js 1, the Vercel AI SDK 7 (also with content
  off, and not traced for a call that sets `telemetry: { isEnabled: false }`), the OpenAI Agents SDK (0.4.12 or later),
  Google's Gen AI SDK (1.0.1 to 3, generate and stream), Google's Agent Development Kit 1 and 2 and Mistral's SDK
  (1.0.1 to 3) are traced where their cells pass, on Node.js 22, 24 and 26 as CommonJS and as ES modules. Each range
  is what the oldest and the newest release of the series proved (`nodejs/qualification.json`). A model call counts once, as
  its innermost span: a provider call under LangChain.js or the OpenAI Agents SDK is now the child of the framework's span
  for it, where the two used to be siblings and counted twice.
- `scripts/qualify_nodejs_local.py` runs the Node.js cells, the overhead budget and the image tests' workloads without
  containers, on Node.js binaries of the machine, with the payload assembled from `nodejs/` and the mock as a process.

### Changed

- The kit's settings take the names the Impact SDK already reads, so an application, its collector and the SDK name a
  key and an address one way: `IMPACT_API_KEY` for the ingest key and `IMPACT_ENDPOINT` for the ingest address, with
  `IMPACT_API_KEY_SECRET` for a secret that holds the key and `IMPACT_API_KEY_FILE` for a file that does. The setup
  command writes them to `.env`, and the collector, the gateway, the Lambda layers, the ECS pattern and the VM package
  read them. The reporter still reads its earlier names, `IMPACT_INGEST_ENDPOINT`, `IMPACT_INGEST_KEY_FILE` and
  `IMPACT_KEY_SECRET`, when the new ones are not set, until 1.0.0. The address keeps its meaning everywhere.
- The release action 1.2.0 reads impact.ai's trace endpoint as `IMPACT_ENDPOINT` and the fallback key as `IMPACT_API_KEY`,
  the names the Impact SDK and the rest of the kit read. It still reads `IMPACT_OTLP_TRACES_ENDPOINT`, `IMPACT_PRODUCT_KEY`
  and its `product-key` input, which are deprecated, until the kit's 1.0.0. A job with `id-token: write` reports with its
  GitHub token and needs no key: remove `product-key` from the workflow and keep no key in GitHub.
- The public repository is `Impact-AI/impact-ai` (it was `Impact-AI/impact-autoinstrumentation`), the one tools
  repository for the kit and the release action. The release workflow's identity, the image labels, the chart's links and
  the commands that verify a release name it; GitHub sends the old name's links and clones to the new one.
- A Python AI library is traced only in the versions its qualification cells prove (`python/qualification.json`),
  which includes every version traced before. A workload with another version runs without that library's
  instrumentation, and the setup report says what Impact AI traces and what the workload runs.
- The Operator switches off every language it can inject other than Python and Node.js by name.
- A release is published only from the public repository, and only after the end-to-end suite passed on the tagged
  commit. A final release can follow its release candidate on the same tree.
- The public repository is `Impact-AI/impact-autoinstrumentation` (it was `Impact-AI/impact-ai-k8s`). The signing
  identity of a release is that repository's release workflow; the chart and image names under `ghcr.io/impact-ai` do
  not change. A release arrives there as a pull request that CI checks and a maintainer reviews, and is published only
  from a tag on main. Contributions are signed off (Developer Certificate of Origin) instead of a contributor agreement.
- The chart README is shorter; the detail moved to `docs/`. Documents say which images a release publishes and which
  Kubernetes versions CI tests; the compatibility page lists what each release carries.
- Dependency updates: the OpenTelemetry Python packages, `opentelemetry-instrumentation-bedrock` 0.63.1,
  `@arizeai/openinference-instrumentation-openai` 4.7.1, the OpenTelemetry JavaScript packages 3.1.1, and the
  reporter's Go base image.
- The setup report also names the tool beside the package: `impact.setup.tool`, `impact.setup.tool.version`,
  `impact.setup.exporter` and `impact.setup.alongside`, names and a flag, never a setting's value. LangSmith's
  default tracing is reported beside the package.
- Each package ships a coexistence list: the package starts beside a tracer only where a proven cell of that list
  says so. The lists are empty, so every tracer keeps the stand-down.

### Fixed

- The Node.js layer for AWS Lambda traces the model calls of an ES module function again: AWS's Node.js runtime starts node with
  `--no-experimental-require-module`, where the package could not load the in-thread loader hook and silently traced nothing; it now
  falls back to the loader hook on its own thread, and the layer's start no longer runs a second time inside that thread.

- Require TLS 1.2 or newer for Python telemetry export, including when system defaults allow older protocols.

- The Python payload copies its packages instead of linking them from the build cache.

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
