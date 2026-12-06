// SPDX-License-Identifier: Apache-2.0

package capture

import (
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/relay/otlp"
)

// loadBatch reads testdata/obi-batch.json: what OBI exports for one node, as OTLP/JSON. It holds, in the workload
// shop/assistant, an OpenAI chat call with content and a URL with a planted key, a rate-limited call with a provider
// error text, an embedding, an Anthropic call, a vector store call, a tool call, a plain HTTP call, a server span and a
// database query with its text; and a call of another workload, and of a process without Kubernetes names.
func loadBatch(t *testing.T) otlp.Traces {
	t.Helper()
	b, err := os.ReadFile("testdata/obi-batch.json")
	if err != nil {
		t.Fatal(err)
	}
	tr, err := otlp.Unmarshal(b)
	if err != nil {
		t.Fatal(err)
	}
	return tr
}

func spansOf(tr otlp.Traces) []otlp.Span {
	var out []otlp.Span
	for _, rs := range tr.ResourceSpans {
		for _, ss := range rs.ScopeSpans {
			out = append(out, ss.Spans...)
		}
	}
	return out
}

func attr(attrs otlp.Attributes, key string) (string, bool) {
	for _, kv := range attrs {
		if kv.Key == key {
			switch {
			case kv.Value.StringValue != nil:
				return *kv.Value.StringValue, true
			case kv.Value.IntValue != nil:
				return strconv.FormatInt(int64(*kv.Value.IntValue), 10), true
			}
			return "<non-string>", true
		}
	}
	return "", false
}

func byName(t *testing.T, spans []otlp.Span, name string) otlp.Span {
	t.Helper()
	for _, s := range spans {
		if s.Name == name {
			return s
		}
	}
	t.Fatalf("no span %q in %v", name, names(spans))
	return otlp.Span{}
}

func names(spans []otlp.Span) []string {
	var out []string
	for _, s := range spans {
		out = append(out, s.Name)
	}
	return out
}

var shop = []Workload{{Namespace: "shop", Name: "assistant"}}

func TestOnlyModelCallsOfChosenWorkloadsLeave(t *testing.T) {
	out, st := Filter(loadBatch(t), Options{Workloads: shop})
	got := names(spansOf(out))
	slices.Sort(got)
	want := []string{"chat claude-sonnet", "chat gpt-4o-mini", "chat gpt-4o-mini", "embeddings text-embedding-3-small"}
	if !slices.Equal(got, want) {
		t.Fatalf("kept %v, want %v", got, want)
	}
	// 10 spans of shop/assistant (4 model calls, and a vector store, a tool, an HTTP client, an HTTP server, a database
	// and a server-kind span that only claims to be a chat), 1 of another workload, 1 with no Kubernetes names.
	if st.Seen != 12 || st.Kept != 4 || st.NotAI != 6 || st.NotChosen != 2 {
		t.Fatalf("stats %+v", st)
	}
	if len(out.ResourceSpans) != 1 {
		t.Fatalf("%d resources, want the one of shop/assistant", len(out.ResourceSpans))
	}
}

func TestWithoutNamedWorkloadsOBIsSelectionStands(t *testing.T) {
	out, st := Filter(loadBatch(t), Options{})
	if st.Kept != 6 || st.NotChosen != 0 || len(out.ResourceSpans) != 3 {
		t.Fatalf("kept %d, resources %d, stats %+v", st.Kept, len(out.ResourceSpans), st)
	}
}

func TestACallOfAnotherNamespaceWithTheSameNameIsNotChosen(t *testing.T) {
	_, st := Filter(loadBatch(t), Options{Workloads: []Workload{{Namespace: "elsewhere", Name: "assistant"}}})
	if st.Kept != 0 {
		t.Fatalf("kept %d spans of a workload that was not chosen", st.Kept)
	}
}

func TestCallsOnlyKeepsNoContentAndSaysSo(t *testing.T) {
	out, st := Filter(loadBatch(t), Options{Workloads: shop})
	chat := byName(t, spansOf(out), "chat gpt-4o-mini")
	if _, ok := attr(chat.Attributes, "gen_ai.input.messages"); ok {
		t.Fatal("a prompt left without payload capture")
	}
	for _, key := range []string{"gen_ai.output.messages", "gen_ai.system_instructions"} {
		if _, ok := attr(chat.Attributes, key); ok {
			t.Fatalf("%s left without payload capture", key)
		}
	}
	if _, ok := attr(chat.Attributes, AttrContent); ok {
		t.Fatal("a span without content is marked as having content")
	}
	if st.ContentWithheld != 2 { // the chat call and the embedding (whose request has an input); its empty output is no content
		t.Fatalf("withheld %d, want 2", st.ContentWithheld)
	}
	for key, want := range map[string]string{
		"gen_ai.provider.name": "openai", "gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4o-mini",
		"gen_ai.response.model": "gpt-4o-mini-2024-07-18", "gen_ai.usage.input_tokens": "12", "gen_ai.usage.output_tokens": "7",
		"server.address": "api.openai.com", "http.response.status_code": "200",
	} {
		if got, ok := attr(chat.Attributes, key); !ok || got != want {
			t.Errorf("%s = %q (%v), want %q", key, got, ok, want)
		}
	}
}

func TestPayloadCaptureKeepsContentMarkedSeenOnTheNetwork(t *testing.T) {
	out, st := Filter(loadBatch(t), Options{Workloads: shop, Content: true})
	spans := spansOf(out)
	chat := byName(t, spans, "chat gpt-4o-mini")
	if v, _ := attr(chat.Attributes, "gen_ai.input.messages"); !strings.Contains(v, "hello there") {
		t.Fatalf("prompt = %q", v)
	}
	if v, _ := attr(chat.Attributes, "gen_ai.system_instructions"); v != "You are a helpful assistant" {
		t.Fatalf("instructions = %q", v)
	}
	if v, _ := attr(chat.Attributes, AttrContent); v != ContentSeen {
		t.Fatalf("%s = %q", AttrContent, v)
	}
	// The anthropic call has no content (a payload larger than the buffer, or HTTP/2): the row can say so.
	anth := byName(t, spans, "chat claude-sonnet")
	if v, _ := attr(anth.Attributes, AttrContent); v != ContentMissing {
		t.Fatalf("%s = %q, want %q", AttrContent, v, ContentMissing)
	}
	if st.ContentMissingOn != 2 { // the anthropic call and the rate-limited call
		t.Fatalf("missing on %d, want 2", st.ContentMissingOn)
	}
	// An embedding's output is empty and is no content: only its input is.
	emb := byName(t, spans, "embeddings text-embedding-3-small")
	if _, ok := attr(emb.Attributes, "gen_ai.output.messages"); ok {
		t.Fatal("an empty output was kept")
	}
}

// Nothing the workload or the network held besides the allowed attributes may leave, whatever the options: the planted
// strings are a key in a URL, in a command line and in a provider's error text, a tool's arguments, a query and an
// event.
func TestNothingElseLeaves(t *testing.T) {
	planted := []string{
		"sk-live-abcdefghijklmnop", "api_key=", "event text", "secret question", "a@example.test", "payments.example.test",
		"token=abc", "Rate limit", "process.command_args", "host.name", "host.id", "user_agent", "url.", "http.route",
		"obi.span.note", "db.query", "/health", "pinecone", "datadog", "x\":\"y",
	}
	for _, content := range []bool{false, true} {
		out, _ := Filter(loadBatch(t), Options{Workloads: shop, Content: content})
		b, err := otlp.Marshal(out)
		if err != nil {
			t.Fatal(err)
		}
		text := string(b)
		for _, p := range planted {
			if strings.Contains(text, p) {
				t.Errorf("content=%v: %q left in %s", content, p, text)
			}
		}
		for _, s := range spansOf(out) {
			if len(s.Events) != 0 || len(s.Links) != 0 || s.Status.Message != "" || s.TraceState != "" {
				t.Errorf("content=%v: span %q kept events, links, a status message or a trace state", content, s.Name)
			}
		}
	}
}

func TestResourcesKeepNamesAndSayWhereTheyCameFrom(t *testing.T) {
	out, _ := Filter(loadBatch(t), Options{Workloads: shop})
	res := out.ResourceSpans[0].Resource.Attributes
	for key, want := range map[string]string{
		"service.name": "assistant", "k8s.namespace.name": "shop", "k8s.deployment.name": "assistant",
		"k8s.cluster.name": "test-cluster", "telemetry.sdk.language": "go",
		otlp.AttrSourceID: "obi", otlp.AttrSourceRoute: "capture", otlp.AttrSourceDecoder: DecoderName,
		AttrFidelity: FidelityCallsOnly,
	} {
		if got, ok := attr(res, key); !ok || got != want {
			t.Errorf("%s = %q (%v), want %q", key, got, ok, want)
		}
	}
	// The payload's own claim of another source and another fidelity was replaced, and each key is there once.
	seen := map[string]int{}
	for _, kv := range res {
		seen[kv.Key]++
	}
	for key, n := range seen {
		if n != 1 {
			t.Errorf("%s appears %d times", key, n)
		}
	}
	for _, gone := range []string{"process.command_args", "process.pid", "host.name", "host.id", "os.type", "service.instance.id", "telemetry.sdk.name"} {
		if _, ok := attr(res, gone); ok {
			t.Errorf("%s was kept", gone)
		}
	}
}

func TestSpanIdentityAndTimesAreKept(t *testing.T) {
	in := loadBatch(t)
	out, _ := Filter(in, Options{Workloads: shop})
	got := byName(t, spansOf(out), "chat claude-sonnet")
	want := byName(t, spansOf(in), "chat claude-sonnet")
	if got.TraceID != want.TraceID || got.SpanID != want.SpanID || got.StartTimeUnixNano != want.StartTimeUnixNano ||
		got.EndTimeUnixNano != want.EndTimeUnixNano || got.Kind != otlp.SpanKindClient {
		t.Fatalf("identity or times changed: %+v", got)
	}
	if got.Status.Code != otlp.StatusUnset {
		t.Fatalf("status %v", got.Status)
	}
	rate := byName(t, spansOf(out), "chat gpt-4o-mini") // the first of two: ordering is the input's
	_ = rate
	var errored int
	for _, s := range spansOf(out) {
		if s.Status.Code == otlp.StatusError {
			errored++
			if v, _ := attr(s.Attributes, "error.type"); v != "429" {
				t.Errorf("error.type = %q", v)
			}
		}
	}
	if errored != 1 {
		t.Fatalf("%d errored spans, want 1", errored)
	}
}

func TestNothingToKeepIsNoBatch(t *testing.T) {
	in := loadBatch(t)
	in.ResourceSpans = in.ResourceSpans[:1]
	in.ResourceSpans[0].ScopeSpans[0].Spans = []otlp.Span{byName(t, spansOf(in), "GET /health"), byName(t, spansOf(in), "SELECT orders")}
	out, st := Filter(in, Options{})
	if len(out.ResourceSpans) != 0 || st.Kept != 0 || st.NotAI != 2 {
		t.Fatalf("%+v %+v", out, st)
	}
}

func TestFilterIsStable(t *testing.T) {
	a, _ := Filter(loadBatch(t), Options{Workloads: shop, Content: true})
	b, _ := Filter(loadBatch(t), Options{Workloads: shop, Content: true})
	ja, _ := otlp.Marshal(a)
	jb, _ := otlp.Marshal(b)
	if string(ja) != string(jb) {
		t.Fatal("the same input gave different bytes")
	}
}

func TestEveryProviderOBIReadsIsDecidedOnPurpose(t *testing.T) {
	// OBI's gen_ai.provider.name value space (pkg/appolly/app/request, genAIProviderNames, v1.0.0). Each is either a model
	// provider or a vector store, and a new one in a later OBI is a decision, not a default.
	obi := []string{
		"openai", "gcp.gen_ai", "gcp.vertex_ai", "gcp.gemini", "anthropic", "cohere", "azure.ai.inference", "azure.ai.openai",
		"ibm.watsonx.ai", "aws.bedrock", "perplexity", "x_ai", "deepseek", "groq", "mistral_ai", "qwen", "voyage", "jina",
		"pinecone", "qdrant", "milvus", "zilliz", "chroma", "weaviate", "generic", "ollama", "litellm", "vllm", "localai",
		"openrouter", "custom",
	}
	vectorStores := []string{"pinecone", "qdrant", "milvus", "zilliz", "chroma", "weaviate"}
	for _, p := range obi {
		if want := !slices.Contains(vectorStores, p); modelProviders[p] != want {
			t.Errorf("provider %q: model provider = %v, want %v", p, modelProviders[p], want)
		}
	}
	if len(modelProviders) != len(obi)-len(vectorStores) {
		t.Errorf("%d model providers, OBI has %d besides the vector stores", len(modelProviders), len(obi)-len(vectorStores))
	}
}
