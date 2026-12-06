// SPDX-License-Identifier: Apache-2.0

package inventory

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"
)

func service(ns, name string, selector map[string]string) obj {
	spec := obj{"type": "ClusterIP", "clusterIP": "192.0.2.10", "ports": []any{obj{"port": 8080}}}
	if selector != nil {
		sel := obj{}
		for k, v := range selector {
			sel[k] = v
		}
		spec["selector"] = sel
	}
	return obj{"metadata": meta(ns, name), "spec": spec}
}

// withTemplateLabels sets the labels of a pod template.
func withTemplateLabels(tmpl obj, labels map[string]string) obj {
	l := obj{}
	for k, v := range labels {
		l[k] = v
	}
	tmpl["metadata"].(obj)["labels"] = l
	return tmpl
}

func podTemplate(labels map[string]string) obj {
	return withTemplateLabels(template(nil, ctr("app")), labels)
}

func servicesOf(t *testing.T, s *Snapshot) []Service {
	t.Helper()
	if s.Services == nil {
		t.Fatal("services is nil: it must always be an array")
	}
	return s.Services
}

func TestServiceMatchesItsWorkload(t *testing.T) {
	f := newFake(t)
	f.list(pathServices, service("shop", "mcp", map[string]string{"app": "mcp-server"}))
	f.list(pathDeployments,
		deployment("shop", "mcp-server", 2, 2, podTemplate(map[string]string{"app": "mcp-server", "tier": "backend"})),
		deployment("shop", "web", 1, 1, podTemplate(map[string]string{"app": "web"})))
	got := servicesOf(t, f.snapshot(Options{}))
	want := []Service{{Namespace: "shop", Name: "mcp", Workloads: []ServiceWorkload{{Kind: "Deployment", Name: "mcp-server"}}}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("services = %+v, want %+v", got, want)
	}
}

func TestServiceMatchesSeveralWorkloadsOfEveryKind(t *testing.T) {
	f := newFake(t)
	sel := map[string]string{"app": "shared", "part": "ai"}
	f.list(pathServices, service("shop", "shared", sel))
	f.list(pathDeployments,
		deployment("shop", "zeta", 1, 1, podTemplate(map[string]string{"app": "shared", "part": "ai"})),
		deployment("shop", "alpha", 1, 1, podTemplate(map[string]string{"app": "shared", "part": "ai", "extra": "yes"})),
		// Only one of the two selector labels: not a match.
		deployment("shop", "partial", 1, 1, podTemplate(map[string]string{"app": "shared"})),
		// Same labels, other namespace: not a match.
		deployment("default", "other-ns", 1, 1, podTemplate(sel)))
	f.list(pathStatefulSets, replicated("shop", "db", ptr(1), 1, podTemplate(sel)))
	f.list(pathDaemonSets, daemonSet("shop", "agent", 3, 3, podTemplate(sel)))
	// A CronJob and a bare pod are not in the set of kinds.
	f.list(pathCronJobs, cronJob("shop", "nightly", false, 0, podTemplate(sel)))
	got := servicesOf(t, f.snapshot(Options{}))
	want := []ServiceWorkload{
		{Kind: "DaemonSet", Name: "agent"},
		{Kind: "Deployment", Name: "alpha"},
		{Kind: "Deployment", Name: "zeta"},
		{Kind: "StatefulSet", Name: "db"},
	}
	if len(got) != 1 || !reflect.DeepEqual(got[0].Workloads, want) {
		t.Errorf("services = %+v, want one service with %v", got, want)
	}
}

func TestServiceWithoutAMatchIsReportedWithNoWorkloads(t *testing.T) {
	f := newFake(t)
	f.list(pathServices, service("shop", "orphan", map[string]string{"app": "gone"}))
	f.list(pathDeployments, deployment("shop", "web", 1, 1, podTemplate(map[string]string{"app": "web"})))
	got := servicesOf(t, f.snapshot(Options{}))
	if len(got) != 1 || got[0].Name != "orphan" || got[0].Workloads == nil || len(got[0].Workloads) != 0 {
		t.Errorf("services = %+v, want orphan with an empty workloads array", got)
	}
	if raw := mustJSON(t, got); !strings.Contains(raw, `"workloads":[]`) {
		t.Errorf("workloads must be an empty array: %s", raw)
	}
}

func TestServiceWithoutASelectorIsSkipped(t *testing.T) {
	f := newFake(t)
	external := service("shop", "stripe", nil)
	external["spec"].(obj)["type"] = "ExternalName"
	external["spec"].(obj)["externalName"] = "api.stripe.example.com"
	f.list(pathServices, external,
		service("shop", "manual", nil),
		service("shop", "empty-selector", map[string]string{}))
	f.list(pathDeployments, deployment("shop", "web", 1, 1, podTemplate(map[string]string{"app": "web"})))
	if got := servicesOf(t, f.snapshot(Options{})); len(got) != 0 {
		t.Errorf("services = %+v, want none", got)
	}
}

func TestServicesFollowTheNamespaceRules(t *testing.T) {
	sel := map[string]string{"app": "x"}
	f := newFake(t)
	f.list(pathNamespaces, namespace("kube-system"), namespace("shop"), namespace("team-a"), namespace("team-b"), terminatingNamespace("dying"))
	f.list(pathServices,
		service("kube-system", "dns", sel), service("shop", "api", sel), service("team-a", "api", sel),
		service("team-b", "api", sel), service("dying", "api", sel), service("impact-system", "gateway", sel))
	f.list(pathDeployments,
		deployment("kube-system", "dns", 1, 1, podTemplate(sel)), deployment("shop", "api", 1, 1, podTemplate(sel)),
		deployment("team-a", "api", 1, 1, podTemplate(sel)), deployment("team-b", "api", 1, 1, podTemplate(sel)))
	names := func(opts Options) []string {
		var out []string
		for _, s := range f.snapshot(opts).Services {
			out = append(out, s.Namespace+"/"+s.Name)
		}
		return out
	}
	if got, want := names(Options{OwnNamespace: "impact-system"}), []string{"shop/api", "team-a/api", "team-b/api"}; !reflect.DeepEqual(got, want) {
		t.Errorf("default rules: %v, want %v", got, want)
	}
	if got, want := names(Options{Include: []string{"team-a", "team-b"}, Exclude: []string{"team-b"}}), []string{"team-a/api"}; !reflect.DeepEqual(got, want) {
		t.Errorf("include and exclude: %v, want %v", got, want)
	}
}

func TestServicesAreSortedWhateverOrderTheAPIAnswersIn(t *testing.T) {
	build := func(reverse bool) string {
		f := newFake(t)
		svcs := []any{
			service("b", "z", map[string]string{"app": "x"}), service("a", "y", map[string]string{"app": "x"}),
			service("a", "x", map[string]string{"app": "x"}),
		}
		deps := []any{
			deployment("a", "w2", 1, 1, podTemplate(map[string]string{"app": "x"})),
			deployment("a", "w1", 1, 1, podTemplate(map[string]string{"app": "x"})),
		}
		if reverse {
			svcs[0], svcs[2] = svcs[2], svcs[0]
			deps[0], deps[1] = deps[1], deps[0]
		}
		f.list(pathNamespaces, namespace("a"), namespace("b"))
		f.list(pathServices, svcs...)
		f.list(pathDeployments, deps...)
		return mustJSON(t, f.snapshot(Options{}).Services)
	}
	a, b := build(false), build(true)
	if a != b {
		t.Errorf("the services depend on the order of the API's answers:\n%s\n%s", a, b)
	}
	want := `[{"namespace":"a","name":"x","workloads":[{"kind":"Deployment","name":"w1"},{"kind":"Deployment","name":"w2"}]},` +
		`{"namespace":"a","name":"y","workloads":[{"kind":"Deployment","name":"w1"},{"kind":"Deployment","name":"w2"}]},` +
		`{"namespace":"b","name":"z","workloads":[]}]`
	if a != want {
		t.Errorf("services = %s\nwant %s", a, want)
	}
}

func TestServicesAreFollowedAcrossPages(t *testing.T) {
	f := newFake(t)
	f.pageSize = 2
	var svcs []any
	for i := 0; i < 5; i++ {
		svcs = append(svcs, service("shop", fmt.Sprintf("svc-%d", i), map[string]string{"app": "x"}))
	}
	f.list(pathServices, svcs...)
	if got := servicesOf(t, f.snapshot(Options{})); len(got) != 5 {
		t.Errorf("got %d services, want 5", len(got))
	}
}

func TestServiceWorkloadsAreCutToTwenty(t *testing.T) {
	f := newFake(t)
	sel := map[string]string{"app": "many"}
	f.list(pathServices, service("shop", "many", sel))
	var deps []any
	for i := 0; i < 30; i++ {
		deps = append(deps, deployment("shop", fmt.Sprintf("w-%02d", i), 1, 1, podTemplate(sel)))
	}
	f.list(pathDeployments, deps...)
	got := servicesOf(t, f.snapshot(Options{}))
	if len(got) != 1 || len(got[0].Workloads) != MaxServiceWorkloads {
		t.Fatalf("services = %+v, want one with %d workloads", got, MaxServiceWorkloads)
	}
	// The cut keeps the first by kind and name, so it does not change from one cycle to the next.
	if first, last := got[0].Workloads[0].Name, got[0].Workloads[19].Name; first != "w-00" || last != "w-19" {
		t.Errorf("kept %s to %s, want w-00 to w-19", first, last)
	}
}

func TestEncodeCutsServicesToTheLimit(t *testing.T) {
	snap := syntheticSnapshot(3, func(int) int { return 1 }, 1, 10)
	for i := 0; i < MaxServices+100; i++ {
		snap.Services = append(snap.Services, Service{Namespace: fmt.Sprintf("ns-%02d", i%7), Name: fmt.Sprintf("svc-%05d", i)})
	}
	snap.Services = append(snap.Services, Service{Namespace: "x", Name: "wide"})
	for i := 0; i < 30; i++ {
		snap.Services[len(snap.Services)-1].Workloads = append(snap.Services[len(snap.Services)-1].Workloads,
			ServiceWorkload{Kind: "Deployment", Name: fmt.Sprintf("w-%02d", i)})
	}
	before := len(snap.Services)
	enc, err := Encode(snap)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := decodeBody(t, enc.Body)
	if len(got.Services) != MaxServices || enc.Services != MaxServices || enc.ServicesDropped != before-MaxServices {
		t.Errorf("body holds %d services, Encoded says %d kept and %d dropped", len(got.Services), enc.Services, enc.ServicesDropped)
	}
	if len(snap.Services) != before {
		t.Error("Encode changed the snapshot it was given")
	}
	for i, s := range got.Services {
		if len(s.Workloads) > MaxServiceWorkloads {
			t.Fatalf("%s/%s has %d workloads", s.Namespace, s.Name, len(s.Workloads))
		}
		if i > 0 && compareServices(got.Services[i-1], s) >= 0 {
			t.Fatalf("services are not sorted at %d", i)
		}
	}
	if len(got.Workloads) != 3 {
		t.Errorf("the workloads must not be cut for the services: %d", len(got.Workloads))
	}
}

func TestEncodeDropsServicesOnlyWhenTheyAloneAreTooLarge(t *testing.T) {
	snap := syntheticSnapshot(5, func(int) int { return 1 }, 1, 10)
	// Random names barely compress: 5000 services of 20 workloads of 100 characters is about 10 MB.
	snap.Services = nil
	for i := 0; i < MaxServices; i++ {
		s := Service{Namespace: "shop", Name: fmt.Sprintf("svc-%05d", i)}
		for j := 0; j < MaxServiceWorkloads; j++ {
			s.Workloads = append(s.Workloads, ServiceWorkload{Kind: "Deployment", Name: fmt.Sprintf("%05d-%02d-%s", i, j, strings.Repeat(string(rune('a'+(i*7+j)%26)), 60))})
		}
		snap.Services = append(snap.Services, s)
	}
	enc, err := Encode(snap)
	if err != nil {
		t.Fatal(err)
	}
	if len(enc.Body) > MaxBodyBytes {
		t.Fatalf("body is %d bytes, over %d", len(enc.Body), MaxBodyBytes)
	}
	got, _ := decodeBody(t, enc.Body)
	if len(got.Services) != enc.Services || enc.Services+enc.ServicesDropped != MaxServices {
		t.Errorf("body holds %d services; Encoded says kept %d dropped %d", len(got.Services), enc.Services, enc.ServicesDropped)
	}
}

func TestSnapshotServicesJSONShapeAndNoValues(t *testing.T) {
	f := newFake(t)
	f.list(pathServices,
		service("shop", "mcp", map[string]string{"app": "mcp-server"}),
		service("shop", "odd", map[string]string{"api-token": fakeKey}))
	f.list(pathDeployments, deployment("shop", "mcp-server", 1, 1,
		withTemplateLabels(template(nil, ctr("app", env("KEY", fakeKey))), map[string]string{"app": "mcp-server", "team": "payments-secret-team"})))
	raw := mustJSON(t, f.snapshot(Options{}))
	var top struct {
		Services []map[string]any `json:"services"`
	}
	if err := json.Unmarshal([]byte(raw), &top); err != nil {
		t.Fatal(err)
	}
	if len(top.Services) != 2 {
		t.Fatalf("services = %v", top.Services)
	}
	for _, s := range top.Services {
		if len(s) != 3 {
			t.Errorf("a service has fields beyond namespace, name and workloads: %v", s)
		}
		for _, w := range s["workloads"].([]any) {
			if len(w.(map[string]any)) != 2 {
				t.Errorf("a workload has fields beyond kind and name: %v", w)
			}
		}
	}
	want := `"services":[{"namespace":"shop","name":"mcp","workloads":[{"kind":"Deployment","name":"mcp-server"}]},` +
		`{"namespace":"shop","name":"odd","workloads":[]}]`
	if !strings.Contains(raw, want) {
		t.Errorf("snapshot lacks %s\n%s", want, raw)
	}
	for _, leak := range []string{fakeKey, "api-token", "mcp-server\"}],\"selector", "payments-secret-team", "selector", "192.0.2.10", "8080", "clusterIP"} {
		if strings.Contains(raw, leak) {
			t.Errorf("the snapshot contains %q", leak)
		}
	}
}

func TestRefusedServicesListLeavesTheFieldOut(t *testing.T) {
	f := newFake(t)
	f.srv.HandleStatus(pathServices, http.StatusForbidden, `{}`)
	f.list(pathDeployments, deployment("shop", "web", 1, 1, podTemplate(map[string]string{"app": "web"})))
	snap := f.snapshot(Options{})
	if len(snap.Workloads) != 1 || snap.Services != nil {
		t.Fatalf("a refused services list must keep the workloads and leave services nil: %+v", snap)
	}
	raw := mustJSON(t, snap)
	if strings.Contains(raw, `"services"`) {
		t.Errorf("the snapshot must not contain services: %s", raw)
	}
	enc, err := Encode(snap)
	if err != nil {
		t.Fatal(err)
	}
	var top map[string]json.RawMessage
	zr, _ := decodeBody(t, enc.Body)
	if zr.Services != nil {
		t.Errorf("the encoded body holds services: %+v", zr.Services)
	}
	body, _ := json.Marshal(enc.Snapshot)
	if err := json.Unmarshal(body, &top); err != nil {
		t.Fatal(err)
	}
	if _, ok := top["services"]; ok {
		t.Error("the encoded snapshot has a services key")
	}
}

func TestSuccessfulEmptyServicesListIsAnEmptyArray(t *testing.T) {
	f := newFake(t)
	f.list(pathDeployments, deployment("shop", "web", 1, 1, podTemplate(map[string]string{"app": "web"})))
	enc, err := Encode(f.snapshot(Options{}))
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(enc.Snapshot)
	if !strings.Contains(string(body), `"services":[]`) {
		t.Errorf("a successful list with no Services must say services: []: %s", body)
	}
}

func TestUninstallNoticeHasNoServices(t *testing.T) {
	f := newFake(t)
	snap, err := f.collector(Options{}).UninstallNotice(t.Context(), 1)
	if err != nil {
		t.Fatal(err)
	}
	if raw := mustJSON(t, snap); !strings.Contains(raw, `"services":[]`) {
		t.Errorf("the notice must send services as an empty array: %s", raw)
	}
}
