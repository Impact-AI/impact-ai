// SPDX-License-Identifier: Apache-2.0

package cover

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/copyroutes"
)

const (
	plantedToken = "planted-vendor-token-5f3a9"
	gateway      = "http://impact-forward.impact-ai.svc"
)

// ports hands out one port for each distinct route and remembers the specs it was asked for.
type ports struct {
	byName map[string]int
	specs  []copyroutes.Spec
}

func (p *ports) Port(_ context.Context, s copyroutes.Spec) (int, error) {
	if p.byName == nil {
		p.byName = map[string]int{}
	}
	p.specs = append(p.specs, s)
	if port, ok := p.byName[s.Name()]; ok {
		return port, nil
	}
	p.byName[s.Name()] = 8400 + len(p.byName)
	return p.byName[s.Name()], nil
}

func podWith(env ...EnvVar) Pod {
	return Pod{Namespace: "shop", Containers: []PodContainer{{Index: 0, Name: "app", HasEnv: true, Env: env}}}
}

func lit(index int, name, value string) EnvVar { return EnvVar{Index: index, Name: name, Value: value} }

func TestCopyPointsEachToolsSettingAtTheGatewayAndKeepsTheOriginalForTheRoute(t *testing.T) {
	cases := map[string]struct {
		env      []EnvVar
		spec     copyroutes.Spec
		replaced string // the path of the replaced value, or "" when a variable is added
		value    string
	}{
		"Datadog's agent address": {
			env:      []EnvVar{lit(0, "DD_TRACE_AGENT_URL", "http://datadog-agent.monitoring.svc:8126")},
			spec:     copyroutes.Spec{Protocol: "relay", Target: "http://datadog-agent.monitoring.svc:8126", Decode: "datadog"},
			replaced: "/spec/containers/0/env/0/value",
			value:    gateway + ":8400",
		},
		"Datadog's agent host alone": {
			env:   []EnvVar{lit(0, "DD_AGENT_HOST", "datadog-agent.monitoring.svc")},
			spec:  copyroutes.Spec{Protocol: "relay", Target: "http://datadog-agent.monitoring.svc:8126", Decode: "datadog"},
			value: gateway + ":8400",
		},
		"Datadog's agent host and port": {
			env:   []EnvVar{lit(0, "DD_AGENT_HOST", "agent"), lit(1, "DD_TRACE_AGENT_PORT", "8200")},
			spec:  copyroutes.Spec{Protocol: "relay", Target: "http://agent:8200", Decode: "datadog"},
			value: gateway + ":8400",
		},
		"Traceloop's base URL": {
			env:      []EnvVar{lit(2, "TRACELOOP_BASE_URL", "https://api.traceloop.example?token="+plantedToken)},
			spec:     copyroutes.Spec{Protocol: "otlp-http", Target: "https://api.traceloop.example?token=" + plantedToken, Source: "traceloop", Base: true},
			replaced: "/spec/containers/0/env/2/value",
			value:    gateway + ":8400",
		},
		"Phoenix's endpoint with the traces path": {
			env:      []EnvVar{lit(0, "PHOENIX_COLLECTOR_ENDPOINT", "http://phoenix.obs.svc:6006/v1/traces")},
			spec:     copyroutes.Spec{Protocol: "otlp-http", Target: "http://phoenix.obs.svc:6006/v1/traces", Source: "phoenix"},
			replaced: "/spec/containers/0/env/0/value",
			value:    gateway + ":8400/v1/traces",
		},
		"OpenTelemetry's traces endpoint": {
			env:      []EnvVar{lit(0, "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "http://collector.obs.svc:4318/v1/traces")},
			spec:     copyroutes.Spec{Protocol: "otlp-http", Target: "http://collector.obs.svc:4318/v1/traces", Source: "otlp"},
			replaced: "/spec/containers/0/env/0/value",
			value:    gateway + ":8400/v1/traces",
		},
		"OpenTelemetry's endpoint": {
			env:      []EnvVar{lit(0, "OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.obs.svc:4318")},
			spec:     copyroutes.Spec{Protocol: "otlp-http", Target: "http://collector.obs.svc:4318", Source: "otlp", Base: true},
			replaced: "/spec/containers/0/env/0/value",
			value:    gateway + ":8400",
		},
		"OpenTelemetry over gRPC": {
			env:      []EnvVar{lit(0, "OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.obs.svc:4317/"), lit(1, "OTEL_EXPORTER_OTLP_PROTOCOL", "grpc")},
			spec:     copyroutes.Spec{Protocol: "otlp-grpc", Target: "http://collector.obs.svc:4317", Source: "otlp"},
			replaced: "/spec/containers/0/env/0/value",
			value:    gateway + ":8400",
		},
		"OpenTelemetry on the gRPC port without a protocol": {
			env:      []EnvVar{lit(0, "OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.obs.svc:4317")},
			spec:     copyroutes.Spec{Protocol: "otlp-grpc", Target: "http://collector.obs.svc:4317", Source: "otlp"},
			replaced: "/spec/containers/0/env/0/value",
			value:    gateway + ":8400",
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			book := &ports{}
			c := &Copier{Ports: book, Gateway: gateway}
			ops := c.Patch(context.Background(), podWith(tc.env...), CopyEntry{Namespace: "shop", Scope: "all"}, "shop/Deployment/api")
			if len(ops) == 0 {
				t.Fatal("the pod was left alone")
			}
			if len(book.specs) != 1 || book.specs[0] != tc.spec {
				t.Errorf("route = %+v, want %+v", book.specs, tc.spec)
			}
			first := ops[0]
			if tc.replaced != "" {
				if first.Op != "replace" || first.Path != tc.replaced || first.Value != tc.value {
					t.Errorf("first op = %+v, want replace %s with %s", first, tc.replaced, tc.value)
				}
			} else if m, ok := first.Value.(map[string]string); first.Op != "add" || !strings.HasSuffix(first.Path, "/env/-") || !ok || m["name"] != "DD_TRACE_AGENT_URL" || m["value"] != tc.value {
				t.Errorf("first op = %+v, want DD_TRACE_AGENT_URL added with %s", first, tc.value)
			}
			if err := ValidatePatch(ops); err != nil {
				t.Errorf("the patch does not validate: %v", err)
			}
			// The patch carries the gateway's address and the route's name: never the original target.
			encoded, _ := json.Marshal(ops)
			if strings.Contains(string(encoded), plantedToken) || strings.Contains(string(encoded), "traceloop.example") {
				t.Errorf("the patch holds the original target: %s", encoded)
			}
			if !strings.Contains(string(encoded), tc.spec.Name()) {
				t.Errorf("the patch does not name its route %s: %s", tc.spec.Name(), encoded)
			}
		})
	}
}

func TestCopyLeavesAPodAloneWhenTheSettingCannotBeSwitched(t *testing.T) {
	ref := func(index int, name string) EnvVar { return EnvVar{Index: index, Name: name, FromRef: true} }
	cases := map[string][]EnvVar{
		"a setting from a Secret":        {ref(0, "TRACELOOP_BASE_URL")},
		"a setting from a ConfigMap":     {ref(0, "OTEL_EXPORTER_OTLP_ENDPOINT")},
		"Datadog's host from the node":   {ref(0, "DD_AGENT_HOST")},
		"a Unix socket":                  {lit(0, "DD_TRACE_AGENT_URL", "unix:///var/run/datadog/apm.socket")},
		"no setting":                     {},
		"an address that is not a URL":   {lit(0, "OTEL_EXPORTER_OTLP_ENDPOINT", "collector:4318")},
		"a scheme the gateway cannot do": {lit(0, "OTEL_EXPORTER_OTLP_ENDPOINT", "ftp://collector")},
	}
	for name, env := range cases {
		t.Run(name, func(t *testing.T) {
			book := &ports{}
			c := &Copier{Ports: book, Gateway: gateway}
			if ops := c.Patch(context.Background(), podWith(env...), CopyEntry{Namespace: "shop", Scope: "all"}, "shop/Deployment/api"); len(ops) != 0 {
				t.Errorf("ops = %+v, want none", ops)
			}
			if len(book.specs) != 0 {
				t.Errorf("a route was made for it: %+v", book.specs)
			}
		})
	}
}

func TestCopyFailsClosedForTheScopeItCannotApply(t *testing.T) {
	c := &Copier{Ports: &ports{}, Gateway: gateway}
	if ops := c.Patch(context.Background(), podWith(lit(0, "OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4318")), CopyEntry{Namespace: "shop", Scope: "ai"}, "w"); len(ops) != 0 {
		t.Errorf("a pod limited to AI spans was switched and would have copied all of them: %+v", ops)
	}
}

func TestCopyDoesNotSwitchAPodTwice(t *testing.T) {
	c := &Copier{Ports: &ports{}, Gateway: gateway}
	pod := podWith(lit(0, "OTEL_EXPORTER_OTLP_ENDPOINT", gateway+":8400"))
	if ops := c.Patch(context.Background(), pod, CopyEntry{Namespace: "shop", Scope: "all"}, "w"); len(ops) != 0 {
		t.Errorf("ops = %+v, want none: it already points at the gateway", ops)
	}
}

func TestCopyKeepsTheLabelsAndAnnotationsAPodHas(t *testing.T) {
	c := &Copier{Ports: &ports{}, Gateway: gateway}
	pod := podWith(lit(0, "OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4318"))
	pod.Annotations = map[string]string{"a": ""}
	pod.Labels = map[string]string{"app": ""}
	ops := c.Patch(context.Background(), pod, CopyEntry{Namespace: "shop", Scope: "all"}, "w")
	var paths []string
	for _, op := range ops {
		paths = append(paths, op.Path)
	}
	want := []string{"/spec/containers/0/env/0/value", "/metadata/annotations/impact.ai~1copy", "/metadata/labels/impact.ai~1copy-switched"}
	if strings.Join(paths, " ") != strings.Join(want, " ") {
		t.Errorf("paths = %v, want %v", paths, want)
	}
}

func TestValidatePatchRefusesWhatCopyMayNotDo(t *testing.T) {
	cases := map[string]Op{
		"a replace outside the env values": {Op: "replace", Path: "/spec/containers/0/image", Value: gateway + ":8400"},
		"a remove":                         {Op: "remove", Path: "/spec/containers/0/env/0"},
		"a value that is not http":         {Op: "replace", Path: "/spec/containers/0/env/0/value", Value: "https://x.example"},
		"a credential in the value":        {Op: "replace", Path: "/spec/containers/0/env/0/value", Value: "http://user:secret@collector.example:8400"},
		"a variable other than Datadog's":  {Op: "add", Path: "/spec/containers/0/env/-", Value: map[string]string{"name": "HTTPS_PROXY", "value": gateway + ":8400"}},
		"a bigger label set":               {Op: "add", Path: "/metadata/labels", Value: map[string]string{CopyLabel: "true", "x": "y"}},
	}
	for name, op := range cases {
		if err := ValidatePatch([]Op{op}); err == nil {
			t.Errorf("%s: accepted %+v", name, op)
		}
	}
}

// The webhook reads the value of the exporter variables of a pod being created and of no other variable.
func TestTheWebhookKeepsOnlyExporterVariables(t *testing.T) {
	const review = `{"apiVersion":"admission.k8s.io/v1","kind":"AdmissionReview","request":{"uid":"u","operation":"CREATE","namespace":"shop","object":{
"metadata":{"name":"api-1","ownerReferences":[{"kind":"ReplicaSet","name":"api-5d","controller":true}]},
"spec":{"containers":[{"name":"app","env":[
 {"name":"DATABASE_URL","value":"postgres://user:planted-db-password@db/app"},
 {"name":"API_KEY","valueFrom":{"secretKeyRef":{"name":"keys","key":"api"}}},
 {"value":"http://collector:4318","name":"OTEL_EXPORTER_OTLP_ENDPOINT"},
 {"name":"TRACELOOP_BASE_URL","valueFrom":{"secretKeyRef":{"name":"traceloop","key":"url"}}}]}]}}}}`
	var r Review
	if err := json.Unmarshal([]byte(review), &r); err != nil {
		t.Fatal(err)
	}
	pod := r.Pod()
	if len(pod.Containers) != 1 || !pod.Containers[0].HasEnv {
		t.Fatalf("containers = %+v", pod.Containers)
	}
	env := pod.Containers[0].Env
	if len(env) != 2 || env[0] != (EnvVar{Index: 2, Name: "OTEL_EXPORTER_OTLP_ENDPOINT", Value: "http://collector:4318"}) ||
		env[1] != (EnvVar{Index: 3, Name: "TRACELOOP_BASE_URL", FromRef: true}) {
		t.Errorf("env = %+v", env)
	}
	if encoded := (strings.Join([]string{env[0].Name, env[0].Value, env[1].Name, env[1].Value}, " ")); strings.Contains(encoded, "planted-db-password") {
		t.Error("another variable's value was kept")
	}
}

func TestTheWebhookSwitchesAListedWorkloadAndStopsWhenItLeavesTheList(t *testing.T) {
	book := &ports{}
	store := &Store{}
	d := &Decider{Store: store, Instrumentation: "impact-ai/impact", Copy: &Copier{Ports: book, Gateway: gateway}}
	srv := httptest.NewServer(NewHandler(d, nil))
	defer srv.Close()
	const review = `{"apiVersion":"admission.k8s.io/v1","kind":"AdmissionReview","request":{"uid":"u","operation":"CREATE","namespace":"shop","object":{
"metadata":{"name":"api-1","ownerReferences":[{"kind":"ReplicaSet","name":"api-5d79c8","controller":true}],"labels":{"pod-template-hash":"5d79c8"}},
"spec":{"containers":[{"name":"app","env":[{"name":"OTEL_EXPORTER_OTLP_ENDPOINT","value":"http://collector:4318"}]}]}}}}`
	post := func() reviewResponse {
		resp, err := http.Post(srv.URL+"/mutate", "application/json", strings.NewReader(review))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out reviewResponse
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	if out := post(); len(out.Response.Patch) != 0 {
		t.Fatalf("a pod with no list was patched: %s", out.Response.Patch)
	}
	list, err := ParseList([]byte(`{"schema":"impact.cover.v2","version":3,"automatic":true,"workloads":[],"copy":[{"namespace":"shop","kind":"Deployment","name":"api","scope":"all"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	store.Set(list)
	out := post()
	if !out.Response.Allowed || !strings.Contains(string(out.Response.Patch), gateway+":8400") {
		t.Fatalf("response = %+v, want the pod patched to the gateway", out.Response)
	}
	// Stop copying: the entry leaves the list, and a new pod keeps its own target at once.
	list, _ = ParseList([]byte(`{"schema":"impact.cover.v2","version":4,"automatic":true,"workloads":[],"copy":[]}`))
	store.Set(list)
	if out := post(); len(out.Response.Patch) != 0 {
		t.Errorf("a pod of a workload that left the list was patched: %s", out.Response.Patch)
	}
	// A namespace entry covers every workload of the namespace.
	list, _ = ParseList([]byte(`{"schema":"impact.cover.v2","version":5,"automatic":true,"workloads":[],"copy":[{"namespace":"shop","scope":"all"}]}`))
	store.Set(list)
	if out := post(); !strings.Contains(string(out.Response.Patch), gateway+":8400") {
		t.Errorf("a namespace entry did not switch the pod: %s", out.Response.Patch)
	}
}

func TestAV1ListHasNoCopyEntries(t *testing.T) {
	list, err := ParseList([]byte(`{"schema":"impact.cover.v1","version":1,"automatic":true,"workloads":[],"copy":[{"namespace":"shop","scope":"all"}]}`))
	if err != nil || len(list.Copy) != 0 {
		t.Errorf("list = %+v, err = %v: a v1 list carries no copy entries", list, err)
	}
	for name, body := range map[string]string{
		"a scope that is neither": `{"schema":"impact.cover.v2","version":1,"automatic":true,"workloads":[],"copy":[{"namespace":"shop","scope":"some"}]}`,
		"a workload with no name": `{"schema":"impact.cover.v2","version":1,"automatic":true,"workloads":[],"copy":[{"namespace":"shop","kind":"Deployment","scope":"all"}]}`,
		"a bad namespace":         `{"schema":"impact.cover.v2","version":1,"automatic":true,"workloads":[],"copy":[{"namespace":"Shop","scope":"all"}]}`,
	} {
		if _, err := ParseList([]byte(body)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}
