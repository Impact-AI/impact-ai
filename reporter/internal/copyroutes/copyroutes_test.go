// SPDX-License-Identifier: Apache-2.0

package copyroutes

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/kube"
	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/kubesecret"
)

// fake is a Secret with a resource version, as the API server keeps it.
type fake struct {
	mu       sync.Mutex
	data     []byte
	version  int
	gets     int
	patches  int
	conflict int // the next n patches lose a race
}

func (f *fake) Get(_ context.Context, _, _ string) (*kubesecret.Secret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.gets++
	return &kubesecret.Secret{ResourceVersion: string(rune('0' + f.version)), Data: map[string][]byte{Key: f.data}}, nil
}

func (f *fake) Patch(_ context.Context, _, _ string, p kubesecret.Patch) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.patches++
	if f.conflict > 0 {
		f.conflict--
		f.version++
		return &kube.StatusError{Code: http.StatusConflict, Method: http.MethodPatch, Path: "/secret"}
	}
	if p.ResourceVersion != string(rune('0'+f.version)) {
		return &kube.StatusError{Code: http.StatusConflict, Method: http.MethodPatch, Path: "/secret"}
	}
	f.data = *p.Data[Key]
	f.version++
	return nil
}

func book(f *fake) *Book {
	return &Book{Secrets: f, Namespace: "impact-ai", Name: "forward-routes", Pool: Pool{First: 8400, Count: 2}}
}

func TestARouteIsWrittenOnceAndItsPortIsTheSameEverAfter(t *testing.T) {
	f := &fake{}
	b := book(f)
	spec := Spec{Protocol: "relay", Target: "http://datadog-agent.monitoring.svc:8126", Decode: "datadog"}
	port, err := b.Port(context.Background(), spec)
	if err != nil || port != 8400 {
		t.Fatalf("port = %d, %v", port, err)
	}
	again, err := b.Port(context.Background(), spec)
	if err != nil || again != 8400 || f.patches != 1 {
		t.Errorf("port = %d, %v, patches = %d: a known route costs no write", again, err, f.patches)
	}
	// A second cover pod, with nothing cached, finds the route in the Secret and writes nothing.
	other := book(f)
	if port, err := other.Port(context.Background(), spec); err != nil || port != 8400 || f.patches != 1 {
		t.Errorf("port = %d, %v, patches = %d", port, err, f.patches)
	}
	doc, err := parse(f.data)
	if err != nil || len(doc.Routes) != 1 || doc.Routes[0].Name != spec.Name() || doc.Routes[0].Listen != ":8400" || doc.Routes[0].Decode != "datadog" {
		t.Errorf("document = %+v, %v", doc, err)
	}
}

func TestDistinctTargetsGetDistinctPortsAndTheSameTargetSharesOne(t *testing.T) {
	f := &fake{}
	b := book(f)
	a := Spec{Protocol: "otlp-http", Target: "http://a:4318", Source: "otlp", Base: true}
	c := Spec{Protocol: "otlp-http", Target: "http://c:4318", Source: "otlp", Base: true}
	pa, _ := b.Port(context.Background(), a)
	pc, _ := b.Port(context.Background(), c)
	if pa == pc {
		t.Errorf("two targets share port %d", pa)
	}
	third := Spec{Protocol: "relay", Target: "http://d:8126", Decode: "datadog"}
	if _, err := b.Port(context.Background(), third); err != ErrPoolFull {
		t.Errorf("err = %v, want ErrPoolFull", err)
	}
	// The routes already made keep their ports.
	if p, _ := b.Port(context.Background(), a); p != pa {
		t.Errorf("port of the first route = %d, want %d", p, pa)
	}
}

func TestALostRaceReadsTheSecretAgainAndAddsTheRoute(t *testing.T) {
	f := &fake{conflict: 2}
	b := book(f)
	if port, err := b.Port(context.Background(), Spec{Protocol: "relay", Target: "http://x:8126", Decode: "datadog"}); err != nil || port != 8400 {
		t.Fatalf("port = %d, %v", port, err)
	}
	if f.gets != 3 {
		t.Errorf("reads = %d, want 3: one for each attempt", f.gets)
	}
}

func TestTheRouteNameRevealsNothingOfTheTarget(t *testing.T) {
	name := Spec{Protocol: "otlp-http", Target: "https://api.example?token=planted-token-77", Source: "traceloop"}.Name()
	if strings.Contains(name, "planted") || !strings.HasPrefix(name, "c-") || len(name) != 14 {
		t.Errorf("name = %q", name)
	}
	a, b := Spec{Protocol: "relay", Target: "http://a"}, Spec{Protocol: "relay", Target: "http://b"}
	if a.Name() == b.Name() {
		t.Error("two targets share a name")
	}
}

func TestFetchGivesAnEmptyDocumentForASecretWithNoRoutes(t *testing.T) {
	data, err := Fetch(context.Background(), &fake{}, "ns", "n")
	if err != nil || len(data) != 0 {
		t.Errorf("data = %q, err = %v", data, err)
	}
}
