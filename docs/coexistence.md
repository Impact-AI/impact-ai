# Coexistence and stand-down

The kit is built to run in clusters and processes that already have tracing. It never takes injection over from
another injector, and it never adds a second tracer to a process that has one: it stands down. In both cases the
reporter still lists the cluster's workloads.

## Beside another injector in the cluster

When **another injector already owns the cluster** (another OpenTelemetry Operator, the AWS CloudWatch Observability
add-on, Datadog or Dynatrace), `operator.install: auto` leaves the Operator, the webhooks and the `Instrumentation` out
and installs only the reporter and the gateway. The reporter then reports `mode: report-only` and `clusterOwner`, and
Cover your AI names the injector.

* The check reads the cluster's mutating webhook configurations when the chart is installed or upgraded. The installing
  user must be able to list them (a cluster admin can), or the check sees nothing and the Operator is installed.
* `--set operator.install=false` does the same on purpose; `--set operator.install=true` installs the Operator
  regardless.
* Under `helm template` (no cluster to read) the Operator is installed, and the cluster's ID must be given:
  `--set cluster.uid=$(kubectl get namespace kube-system -o jsonpath='{.metadata.uid}')`.
* **Pin `operator.install` after the first install**, to `true`, or to `false` where another injector should keep the
  cluster. `auto` looks at the webhook configurations on every upgrade, so an upgrade made after another injector
  arrived would take the Operator out.
* A pod that already carries an `instrumentation.opentelemetry.io/inject-*` annotation is never touched by the cover
  pod, nor are the workloads of another tracer or injector. The uninstall removes only annotations whose value names
  this install (`impact-ai/impact`), so another injector's stay.

Every language the Operator can inject other than Python, Node.js, Java and .NET (Go, Ruby, PHP, Apache HTTPD and
nginx) is switched off by name in the kit's Operator, so the kit's Operator answers no other language's annotation.

## Beside another tracer in the process

If a covered workload already has a tracer, the package **stands down** at process start: it takes nothing from the
process, and sends one `impact.setup` span with state `pre-existing` and what it found. The workload's own traces go
where they went before. Detection reads directory listings, the command line and the names of environment variables
only; it imports no candidate package.

What counts as a tracer of the workload's own, in Python:

* a launcher: `opentelemetry-instrument`, `ddtrace-run`, `newrelic-admin`, `splunk-py-trace`;
* an installed tracer distribution: Datadog (`ddtrace`, also when Datadog's injector puts it on `PYTHONPATH`),
  Traceloop and OpenLLMetry's per-provider packages, Langfuse, OpenLIT, Logfire, AgentOps, Arize Phoenix and Arize AX,
  OpenInference instrumentations, New Relic, Elastic APM and EDOT, Splunk, the AWS and Azure Monitor OpenTelemetry
  distributions, Honeycomb, and Impact AI's own SDK (`impact`): an application that uses it sends its traces itself;
* an OpenTelemetry pipeline of the workload's own: `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`,
  `OTEL_EXPORTER_OTLP_HEADERS` or `OTEL_EXPORTER_OTLP_TRACES_HEADERS` set by the workload, or a Zipkin or Jaeger
  exporter setting;
* LangSmith in its OpenTelemetry mode (`LANGSMITH_TRACING_MODE` or `LANGCHAIN_TRACING_MODE` set to `otel` or `hybrid`,
  or `OTEL_ONLY` / `OTEL_ENABLED` under either prefix). LangSmith's default tracing uses callbacks and leaves the
  OpenTelemetry provider alone, so the package starts beside it, and LangSmith receives the same runs as without the
  kit.

The Node.js preload stands down the same way when the workload starts a tracer of its own (Impact AI's SDK, `impact-ai`
or `@impact-ai/sdk`, among them), and so does the Java image's launcher when the JVM already runs an agent (an APM
vendor's or an OpenTelemetry agent) or sets up an exporter of its own.

The Operator's `OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER`, `OTEL_LOGS_EXPORTER`, `OTEL_EXPORTER_OTLP_PROTOCOL` and
`OTEL_SERVICE_NAME` defaults are suppressed (the `Instrumentation` defines them as optional references to a ConfigMap
key that does not exist, so Kubernetes leaves them out): ddtrace 4, for one, would otherwise export OTLP to
`localhost:4318` on seeing `OTEL_TRACES_EXPORTER=otlp`.

Where GKE's managed OpenTelemetry, Azure Monitor or the CloudWatch add-on already instruments a workload, the package
stands down for it and Impact AI receives no traces from that workload.

The setup report names the tool it found, its version, the kind of exporter its settings show and whether the
package started beside it ([how injection works](how-injection-works.md#the-tool-beside-the-package)). The package
starts beside a tracer only where the coexistence list it ships proves that tool's series; the lists are empty
today, so every tracer of the workload's own keeps the stand-down.

## Copy to impact.ai: a relay in front of the tracer's own backend

A workload whose tracer owns the process and exports to a backend of its own can send impact.ai a copy without a change
to the tracer or to what its backend receives. The chart can run the forward-first gateway for that (`forward.enabled`,
off by default): a route for each tracer address that passes every request to the original address, with the workload's
own headers, and gives the exporter the backend's own answer. What the backend accepted is decoded in the background and
copied, once, to the kit's gateway, which adds the cluster and sends it to impact.ai with the key.

* **Switch a workload** by pointing its tracer's address at the route's Service, `<release>-forward.<namespace>.svc` on the
  route's port: for Datadog's tracers `DD_TRACE_AGENT_URL=http://impact-ai-forward.impact-ai.svc:8126`. The route lists
  the original address (`target`) and the decoder of its protocol (`decode`: `datadog`, `newrelic` or `zipkin`, for a
  `relay`; an OpenTelemetry exporter names the tool as `source` instead, `otlp-http` or `otlp-grpc`).
* **The backend is unaffected.** A relay passes every request on every path, byte for byte, and the backend's answer goes
  back to the exporter. A copy that cannot be decoded is still relayed. When impact.ai is unreachable the backend still
  receives every span: the copies wait in a queue of at most `forward.queueMiB` per replica, the oldest dropped and counted.
* **Two replicas and a disruption budget.** The chart refuses fewer than two replicas, and a drain or a rollout replaces
  them one at a time.
* **No key, no permission.** The pods hold no ingest key and no Kubernetes permission. The original addresses can hold a
  token: they are written to one Secret, never a ConfigMap, and the pods log only the host. Helm keeps every value in the
  release record, so for an address with a credential create the Secret yourself and name it in `forward.existingSecret`.
* **Undo it** by setting the tracer's address back and removing the route (`forward.enabled=false` once no workload points at
  it): remove the routes last, so a pod that still points at the relay keeps its backend.

Nothing in the chart switches a workload on its own: Cover your AI does not create routes yet, and a workload's address
is changed in its own manifest. The relay and its copies are tested in
[`reporter/internal/forward`](../reporter/internal/forward) (`make test-reporter`), the decoders against the tracers'
own recordings (`make test-datadog`, `make test-newrelic`), and the chart's part in
[`chart/tests/test_chart_forward.py`](../chart/tests/test_chart_forward.py).

### Copy from Cover your AI: the cover pod switches the workloads you choose

With `forward.copy.enabled=true` (and `forward.enabled=true` and the cover pod) you list no routes. When an admin chooses
Copy to impact.ai for a workload (or a namespace) in Cover your AI, impact.ai puts it in the `copy` entries of the list the
cover pod polls (`impact.cover.v2`). The cover pod then, for each pod of that workload as it is created:

1. reads the tracer's exporter setting from the pod's template: Datadog's `DD_TRACE_AGENT_URL` (or `DD_AGENT_HOST`, with
   `DD_TRACE_AGENT_PORT`), Traceloop's `TRACELOOP_BASE_URL`, Phoenix's `PHOENIX_COLLECTOR_ENDPOINT`, or OpenTelemetry's
   `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` and `OTEL_EXPORTER_OTLP_ENDPOINT` (over gRPC when `OTEL_EXPORTER_OTLP_PROTOCOL` says
   `grpc`, or the endpoint is on port 4317 and no protocol is set). It reads the value of these variables and of no other;
2. writes a route for that backend into the one Secret `<release>-forward-routes` (one route for every workload that exports
   to the same backend), which is the only place the original address is kept;
3. points the setting at `http://<release>-forward.<namespace>.svc:<port>` in the pod it admits, and marks the pod with the
   annotation `impact.ai/copy` and the label `impact.ai/copy-switched`.

The gateway reads the Secret through the API every two seconds, so a new route serves within about two seconds, normally before the pod it was made for
has started. Nothing is restarted: a workload is switched at its next rollout, and the workload object does not change.
The hop from the workload to the gateway is plain HTTP inside the cluster; the gateway uses the original scheme onward.

A setting that comes from a Secret or a ConfigMap, a Unix socket, a file, an address that is not http(s), Datadog's host when
the Datadog admission controller sets it, or code is left alone, and the row says why (`secret_ref`, `config_map_ref`, ...).
A workload whose copy is limited to AI spans is left alone too: this kit copies all spans only.
**Stop copying** takes the workload off the list: new pods keep their own address at once, and a pod switched earlier keeps
sending to the gateway, which keeps serving it, until it is replaced. A route is never removed or given another address
while the release stays installed, and the pool (`forward.copy.ports`, 32 by default) is one port for each distinct backend.
`scripts/uninstall-cluster-kit.sh` lists the pods still switched and stops, because the gateway goes with the release;
restart their workloads, or set `IMPACT_UNINSTALL_FORCE=1` to go on and let them export to nothing until they restart.

**What the cover pod may do.** With Copy on, the cover pod gets a service account token whose role may `get` and `patch` that
one Secret and nothing else, and the gateway's role may `get` it. Neither can create, list or read another Secret, and the
cover pod still reads no pod or workload. New Relic's agents (`NEW_RELIC_HOST`, which needs a CA the agent trusts) are not
switched by this version.

Tests: [`chart/tests/test_chart_copy.py`](../chart/tests/test_chart_copy.py),
[`reporter/internal/cover`](../reporter/internal/cover), [`reporter/internal/copyroutes`](../reporter/internal/copyroutes)
(the whole path with a fake API server) and the kind suite [`e2e/test_8_copy.py`](../e2e/test_8_copy.py).

## How this is tested

* The chart leaves the Operator out beside each known injector, and an install beside Datadog names it:
  [`e2e/test_6_report_only.py`](../e2e/test_6_report_only.py).
* Datadog started in code and an `opentelemetry-instrument` entry point keep their own traces on a kind cluster:
  [`e2e/test_2_cover.py`](../e2e/test_2_cover.py).
* Stand-down in containers: [`python/tests/image/test_stand_down.py`](../python/tests/image/test_stand_down.py),
  [`nodejs/tests/image/test_nodejs_stand_down.py`](../nodejs/tests/image/test_nodejs_stand_down.py),
  [`java/tests/image/test_java_stand_down.py`](../java/tests/image/test_java_stand_down.py); the detection rules:
  [`python/tests/unit/test_detect.py`](../python/tests/unit/test_detect.py).
