// SPDX-License-Identifier: Apache-2.0

// Package capture turns what OpenTelemetry's eBPF Instrumentation (OBI) reads from a workload's network calls into the
// spans impact.ai receives, and nothing else.
//
// OBI runs in the same pod as the capture filter and exports its spans to it over the pod's loopback address. OBI sees
// every call of the processes it was told to watch (HTTP requests, database calls, queries with their text, URLs with
// their query strings), so what leaves the pod is decided here, by what is allowed and never by what is removed:
//
//   - a span is kept only when it is a client call to a model provider (gen_ai.provider.name and gen_ai.operation.name
//     say so) made by a chosen workload; a vector store, a tool server (MCP), a database or a plain HTTP call is dropped;
//   - of a kept span only an allowlist of attributes survives: the GenAI keys that name provider, model, operation,
//     token counts and finish reasons, and the server, status and error keys. A URL, a header, a query and a provider's
//     error text never survive;
//   - content (prompts, answers, instructions, tool arguments and results) survives only when payload capture was chosen,
//     and then carries the marker impact.capture.content=seen_on_network;
//   - every resource keeps only names that identify the workload (service and Kubernetes names) and says where its spans
//     came from (impact.source.* = obi, capture).
//
// The network sees what the workload sends to the provider and what the provider answers, and nothing of the workload's
// own steps, so a captured call is at the fidelity "calls only" (impact.capture.fidelity). Standard library only.
package capture

import (
	"strings"

	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/relay/otlp"
)

// Provenance of every captured span: the tool, the route and the version of this decoder. Bump the version when the
// output for the same input changes.
const (
	SourceID     = "obi"
	DecoderName  = "obi-genai/1"
	AttrFidelity = "impact.capture.fidelity"
	AttrContent  = "impact.capture.content"
)

// The values of the attributes above.
const (
	FidelityCallsOnly = "calls_only"
	ContentSeen       = "seen_on_network"
	ContentMissing    = "not_captured"
)

// Workload is a chosen workload: the namespace and the name of the Deployment, StatefulSet, DaemonSet, CronJob or Job
// that owns its pods.
type Workload struct{ Namespace, Name string }

// Options say what is let through.
type Options struct {
	// Content keeps prompts, answers and the other content keys (payload capture was chosen). Without it none leaves.
	Content bool
	// Workloads are the chosen workloads. A span of any other workload is dropped, as one with no Kubernetes names at
	// all. Empty means OBI's own selection alone decides, which is what a test of the filter on its own uses.
	Workloads []Workload
}

// Stats counts a batch: how many spans were read, kept and dropped, and why.
type Stats struct {
	Seen, Kept       int
	NotAI            int // not a client call to a model provider
	NotChosen        int // a call of a workload that was not chosen
	ContentWithheld  int // a kept span that had content, which payload capture was not chosen for
	ContentMissingOn int // a kept span with payload capture chosen that has no content (a payload too large, or HTTP/2)
}

// Add sums two counts.
func (s *Stats) Add(o Stats) {
	s.Seen += o.Seen
	s.Kept += o.Kept
	s.NotAI += o.NotAI
	s.NotChosen += o.NotChosen
	s.ContentWithheld += o.ContentWithheld
	s.ContentMissingOn += o.ContentMissingOn
}

// modelProviders are the values of gen_ai.provider.name that name a place model calls go to: the providers OBI reads,
// the gateways that front them and the embedding and reranking services. The vector stores OBI also reads (pinecone,
// qdrant, milvus, zilliz, chroma, weaviate) are not here on purpose.
var modelProviders = map[string]bool{
	"openai": true, "anthropic": true, "gcp.gemini": true, "gcp.gen_ai": true, "gcp.vertex_ai": true,
	"aws.bedrock": true, "azure.ai.openai": true, "azure.ai.inference": true, "qwen": true, "ollama": true,
	"cohere": true, "mistral_ai": true, "deepseek": true, "groq": true, "x_ai": true, "perplexity": true,
	"ibm.watsonx.ai": true, "voyage": true, "jina": true, "litellm": true, "vllm": true, "localai": true,
	"openrouter": true, "generic": true, "custom": true,
}

// notModelCalls are operations OBI names on spans that are not a call to a model: a tool call (MCP) and a vector search.
var notModelCalls = map[string]bool{"execute_tool": true, "retrieval": true}

// contentKeys hold what the workload and the model said. They are kept only with payload capture.
var contentKeys = map[string]bool{
	"gen_ai.input.messages":      true,
	"gen_ai.output.messages":     true,
	"gen_ai.system_instructions": true,
	"gen_ai.tool.definitions":    true,
	"gen_ai.tool.call.arguments": true,
	"gen_ai.tool.call.result":    true,
	"gen_ai.metadata":            true,
}

// keptKeys are the attributes of a span besides gen_ai.* that survive: where the call went and how it ended.
var keptKeys = map[string]bool{
	"server.address":            true,
	"server.port":               true,
	"http.request.method":       true,
	"http.response.status_code": true,
	"error.type":                true,
	"openai.api.type":           true,
	"aws.bedrock.guardrail.id":  true,
}

// resourceKeys are the attributes of a resource that survive: names, never values.
var resourceKeys = map[string]bool{
	"service.name":           true,
	"service.namespace":      true,
	"telemetry.sdk.language": true,
	"k8s.cluster.name":       true,
	"k8s.namespace.name":     true,
	"k8s.deployment.name":    true,
	"k8s.statefulset.name":   true,
	"k8s.daemonset.name":     true,
	"k8s.replicaset.name":    true,
	"k8s.cronjob.name":       true,
	"k8s.job.name":           true,
	"k8s.pod.name":           true,
	"k8s.pod.uid":            true,
	"k8s.container.name":     true,
	"k8s.node.name":          true,
}

// ownerKeys name the controller of a workload's pods.
var ownerKeys = []string{
	"k8s.deployment.name", "k8s.statefulset.name", "k8s.daemonset.name", "k8s.cronjob.name", "k8s.job.name",
}

// Filter returns the spans of t that impact.ai may receive, rewritten as the package comment says, and what it did. A
// batch with nothing to keep has no resource spans.
func Filter(t otlp.Traces, o Options) (otlp.Traces, Stats) {
	var out otlp.Traces
	var st Stats
	for _, rs := range t.ResourceSpans {
		chosen := o.chosen(rs.Resource.Attributes)
		kept := otlp.ResourceSpans{Resource: otlp.Resource{Attributes: filterAttrs(rs.Resource.Attributes, resourceKeys)}}
		for _, ss := range rs.ScopeSpans {
			scope := otlp.ScopeSpans{Scope: otlp.Scope{Name: ss.Scope.Name, Version: ss.Scope.Version}}
			for _, sp := range ss.Spans {
				st.Seen++
				switch {
				case !isModelCall(sp):
					st.NotAI++
				case !chosen:
					st.NotChosen++
				default:
					scope.Spans = append(scope.Spans, o.rewrite(sp, &st))
					st.Kept++
				}
			}
			if len(scope.Spans) > 0 {
				kept.ScopeSpans = append(kept.ScopeSpans, scope)
			}
		}
		if len(kept.ScopeSpans) > 0 {
			out.ResourceSpans = append(out.ResourceSpans, kept)
		}
	}
	otlp.Provenance{Source: SourceID, Route: otlp.RouteCapture, Decoder: DecoderName}.Apply(&out)
	for i := range out.ResourceSpans {
		out.ResourceSpans[i].Resource.Attributes = append(out.ResourceSpans[i].Resource.Attributes, otlp.Str(AttrFidelity, FidelityCallsOnly))
	}
	return out, st
}

// chosen reports whether the resource belongs to a chosen workload (always, when none were named).
func (o Options) chosen(attrs otlp.Attributes) bool {
	if len(o.Workloads) == 0 {
		return true
	}
	ns := stringOf(attrs, "k8s.namespace.name")
	if ns == "" {
		return false
	}
	for _, key := range ownerKeys {
		name := stringOf(attrs, key)
		if name == "" {
			continue
		}
		for _, w := range o.Workloads {
			if w.Namespace == ns && w.Name == name {
				return true
			}
		}
	}
	return false
}

// isModelCall reports whether a span is a client call to a model provider.
func isModelCall(sp otlp.Span) bool {
	if sp.Kind != otlp.SpanKindClient {
		return false
	}
	provider, op := stringOf(sp.Attributes, "gen_ai.provider.name"), stringOf(sp.Attributes, "gen_ai.operation.name")
	return modelProviders[provider] && op != "" && !notModelCalls[op] && !strings.HasPrefix(op, "chatkit.")
}

// rewrite keeps of a span what is allowed. Events, links, the status message (a provider's error text, which can hold
// anything) and the trace state go.
func (o Options) rewrite(sp otlp.Span, st *Stats) otlp.Span {
	out := otlp.Span{
		TraceID: sp.TraceID, SpanID: sp.SpanID, ParentSpanID: sp.ParentSpanID, Flags: sp.Flags,
		Name: sp.Name, Kind: sp.Kind, StartTimeUnixNano: sp.StartTimeUnixNano, EndTimeUnixNano: sp.EndTimeUnixNano,
		Status: otlp.Status{Code: sp.Status.Code},
	}
	var content, hadContent bool
	for _, kv := range sp.Attributes {
		switch {
		case contentKeys[kv.Key]:
			if emptyValue(kv.Value) {
				continue
			}
			hadContent = true
			if o.Content {
				out.Attributes = append(out.Attributes, kv)
				content = true
			}
		case strings.HasPrefix(kv.Key, "gen_ai."), keptKeys[kv.Key]:
			if !emptyValue(kv.Value) {
				out.Attributes = append(out.Attributes, kv)
			}
		}
	}
	switch {
	case content:
		out.Attributes = append(out.Attributes, otlp.Str(AttrContent, ContentSeen))
	case o.Content:
		out.Attributes = append(out.Attributes, otlp.Str(AttrContent, ContentMissing))
		st.ContentMissingOn++
	case hadContent:
		st.ContentWithheld++
	}
	return out
}

func filterAttrs(in otlp.Attributes, allowed map[string]bool) otlp.Attributes {
	var out otlp.Attributes
	for _, kv := range in {
		if allowed[kv.Key] && !emptyValue(kv.Value) {
			out = append(out, kv)
		}
	}
	return out
}

func stringOf(attrs otlp.Attributes, key string) string {
	for _, kv := range attrs {
		if kv.Key == key && kv.Value.StringValue != nil {
			return *kv.Value.StringValue
		}
	}
	return ""
}

// emptyValue is a value with nothing in it, such as the empty content OBI writes for an embedding.
func emptyValue(v otlp.AnyValue) bool {
	return v.StringValue != nil && *v.StringValue == "" ||
		v.StringValue == nil && v.BoolValue == nil && v.IntValue == nil && v.DoubleValue == nil &&
			v.ArrayValue == nil && v.KvlistValue == nil && v.BytesValue == nil
}
