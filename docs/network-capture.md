# Network capture

Network capture reads a workload's calls to AI providers from the node, with eBPF, without touching the workload. It is
for the languages the kit has no library route for (Go first, then PHP, Ruby, Rust and the rest), so that those workloads
appear in Impact AI beside the rest. It is **off in every install**, it is the **one privileged component of the kit**, and
it is turned on for the workloads you name and no others.

The reading is done by [OpenTelemetry eBPF Instrumentation](https://github.com/open-telemetry/opentelemetry-ebpf-instrumentation)
(OBI) 1.0.0, the upstream image, pinned by digest (`images.obi`). The kit adds a filter in front of the gateway that decides
what may leave the pod.

## What you get

A model call of a chosen workload appears as a span with provider, model, operation, token counts, finish reasons, status
and placement (cluster, namespace, workload, pod). The level is **Calls only**: the network shows what the workload sent to
the provider and what the provider answered, and nothing of the workload's own steps (agents, tools, retrieval). A Go
workload that needs those steps adds a library route as well (OpenInference's middleware for `openai-go`, or Anthropic's own
SDK spans).

| Reads | Notes |
|---|---|
| OpenAI (chat, completions, responses, embeddings), Anthropic, Google AI Studio (Gemini), AWS Bedrock, Qwen (DashScope), Ollama (native API), and the embedding services of Voyage AI, Cohere and Jina AI | Switched on by the chart |
| OpenAI-compatible gateways (LiteLLM, vLLM, LocalAI, OpenRouter), reranking, vector stores, MCP | OBI reads them too; the chart does not switch them on, and the filter would drop vector store and tool spans in any case |

TLS is read where OBI can: for Go, in the process itself (its `crypto/tls`), and for processes that use OpenSSL, in the
library, so no certificate is installed or changed anywhere.

**Content.** By default none leaves: only provider, model, tokens, status and placement. With `networkCapture.payloadCapture:
true`, prompts and answers are kept too and every such span carries `impact.capture.content=seen_on_network`. OBI reads at
most `networkCapture.bufferBytes` (262144 by default, its maximum) of each direction of an HTTP/1 call. A larger payload, and
HTTP/2 content, arrive without content, and with payload capture the span says `impact.capture.content=not_captured` so that the page can say so.
The token counts of a non-streaming answer are at its end, and a streaming answer reports them only if the stream includes the
provider's usage event.

## Turn it on

```sh
helm upgrade --install impact-ai oci://ghcr.io/impact-ai/charts/impact-ai --version <version> -n impact-ai --reset-then-reuse-values \
  --set networkCapture.enabled=true \
  --set 'networkCapture.workloads[0].namespace=shop' \
  --set 'networkCapture.workloads[0].name=assistant'
```

`kind` is `Deployment` unless you set `StatefulSet`, `DaemonSet`, `CronJob` or `Job`. A name with a wildcard is refused, and
so is network capture without a workload. Capture of "all workloads" is not offered. Payload capture is a separate choice
(`--set networkCapture.payloadCapture=true`). The pods run on every Linux node by default; `networkCapture.nodeSelector`
keeps them to the nodes of the chosen workloads. The values are in the [chart README](../chart/impact-ai/README.md#values).

## What the pods are allowed to do

One DaemonSet, `<release>-network-capture`, in the release namespace. Each pod has two containers.

| Container | Image | User | Privileges |
|---|---|---|---|
| `obi` | OBI, by digest | root, read-only root file system, no privilege escalation | The capabilities `BPF`, `PERFMON`, `NET_RAW`, `SYS_PTRACE`, `CHECKPOINT_RESTORE` and `DAC_READ_SEARCH`, and all others dropped; plus `SYS_RESOURCE` with `networkCapture.kernelBefore511` on kernels before 5.11. With `networkCapture.privileged: true` the container is privileged instead |
| `filter` | the kit's reporter image, command `capture` | 65532, read-only root file system | none; `ALL` dropped; the runtime's default seccomp profile |

Besides the containers' own privileges the pod has:

* **`hostPID: true`**, which lets OBI find the processes of the node. OBI attaches to the processes of the chosen workloads
  only (its discovery list is the chart's `workloads`), and the filter drops the spans of any other.
* **Three host paths**, read: `/sys/fs/cgroup` and `/sys/kernel/tracing` (OBI needs the second on recent kernels for its
  own checks), and `/sys/kernel/tracing` must exist as a directory.
* **A Kubernetes role**, `impact-ai-kit-network-capture`: `list` and `watch` on pods, services, nodes and ReplicaSets, which is how
  OBI names the workload of a call. No Secret and no ConfigMap. Only the `obi` container gets the token, by a projected
  volume; the filter has none.

**`SYS_ADMIN` is never added.** OBI uses it for Go context propagation, which writes into the memory of the workload to hand
a trace context to its outgoing calls. Network capture does not change the workload, so that feature is off
(`OTEL_EBPF_BPF_CONTEXT_PROPAGATION=disabled`) and the capability is not granted.

The namespace needs a Pod Security level that admits these pods: `privileged` (the `baseline` and `restricted` levels refuse
host PID, host paths and these capabilities). Label the release namespace for it
(`kubectl label namespace impact-ai pod-security.kubernetes.io/enforce=privileged`), or install the kit's network capture in
the namespace you have set aside for node agents. Nodes that do not allow such pods do not run network capture: **managed
nodes such as EKS Fargate** (no host PID, no host paths) are unsupported, and a cluster policy engine that refuses the pods
leaves the DaemonSet without pods and the page says so.

## What it sees, and what it sends

It sees the network calls of the processes of the chosen workloads on the nodes it runs on, as OBI reads them: requests and
answers, with their URLs, headers and bodies up to the buffer. **That is more than it sends**, and the filter is what stands
between the two. OBI exports its spans to `127.0.0.1` in the pod, where only the filter listens; the filter keeps a span only
when all of these hold:

1. it is a client call (`CLIENT` kind) whose `gen_ai.provider.name` is a model provider and whose `gen_ai.operation.name` is
   not a tool call or a retrieval: a vector store, an MCP tool, a database, a plain HTTP call or a server span is dropped;
2. its resource names a chosen workload (namespace and the name of its Deployment, StatefulSet, DaemonSet, CronJob or Job).

Of a kept span only an allowlist survives: the `gen_ai.*` attributes (the content ones only with payload capture), the server
address and port, the HTTP method and status code, and `error.type`. A URL and its query string (which can hold an API key),
headers, the command line of the process, a provider's error message (the span's status message), events and links never
leave. Of the resource only names survive (service and Kubernetes names). Every span says where it came from
(`impact.source.id=obi`, `impact.source.route=capture`, `impact.source.decoder=obi-genai/1`) and its level
(`impact.capture.fidelity=calls_only`). `reporter capture` is the filter; `reporter/internal/capture` is its source and its
tests.

The kept spans go to the kit's gateway like those of an injected workload, and from there to Impact AI with the cluster's key.
The pods hold no key.

OBI's only configured destination is the filter, and the filter's is the gateway; the pod needs the Kubernetes API (OBI's
metadata) and the gateway, and nothing else.

**No span counts twice.** OBI skips a service that already runs an OpenTelemetry SDK (`exclude_otel_instrumented_services`,
on by default), and a workload that the kit covers by injection or the coding-agent step is not one you name here. Impact
AI is told by a span's source attributes where it came from, so that the service can stop counting a workload's captured
calls once its own spans arrive; that rule belongs to the service, not to this repository.

## Which platforms

| | Supported |
|---|---|
| Operating system, architecture | Linux on amd64 and arm64 (the OBI image is published for both). Windows nodes: no |
| Kernel | 5.8 or later, with BTF (`/sys/kernel/btf/vmlinux` exists). RHEL-based distributions 8 and later (Rocky, Alma, CentOS 8) from 4.18, where Red Hat has backported what OBI needs. Before 5.11 set `networkCapture.kernelBefore511` |
| What OBI's project validates | Kernels 5.10, 5.15, 6.1, 6.6, 6.12, 6.18 and 7.2 on amd64, RHEL 8.9, 8.10 and 9.6, Amazon Linux 2023 (6.1 and 6.12), and an arm64 runner (its support matrix at v1.0.0). It claims nothing beyond these |
| What this kit tests | kind on the kernel of the CI runner (`make e2e`, the network capture module), amd64. arm64 nodes, EKS, AKS and GKE nodes are **not tested** by the kit |
| Go | Go 1.17 or later. OBI instruments `net/http` clients through the library's own entry points, and reads TLS in the process, so the call is read before it is encrypted. A Go binary that OBI cannot find its functions in is read at the network level, where TLS cannot be read |
| Other languages | Any: OBI reads the network calls of the process. Where the calls are encrypted it reads them in the TLS library the process loads (OpenSSL); a TLS library OBI does not know is not read, and the workload shows as not traced |

The kit does not claim a platform that its tests do not run. On a node that does not meet the kernel row, OBI stops at start
and names the missing capability or feature in the container's log (`OTEL_EBPF_ENFORCE_SYS_CAPS=true`); nothing of the
workload changes.

OBI's GenAI attributes are marked as under development by their project. The decoding is versioned (`obi-genai/1`) and the
image is pinned by digest, so a new OBI is a change of this repository, with its tests, and never an upgrade in place.

## Remove it

```sh
helm upgrade impact-ai oci://ghcr.io/impact-ai/charts/impact-ai --version <version> -n impact-ai --reset-then-reuse-values \
  --set networkCapture.enabled=false
```

The DaemonSet, its role, its binding and its configuration go with the next upgrade, and OBI detaches from the processes when
its container stops: the eBPF programs are removed with it and the workloads are as they were. `helm uninstall` removes them
too, and `scripts/uninstall-cluster-kit.sh` deletes the role and binding by their labels if an uninstall was cut short.

## Failure

The workload is never in the path: eBPF reads a copy, and a crash, an OOM kill or a refused pod of the capture DaemonSet
changes nothing for it. If the gateway is down, the filter answers OBI with an error and OBI retries and then drops the batch:
no span is kept anywhere in this pod, which is why a gateway outage loses captured spans (an injected workload's own
exporter has the same limit).
