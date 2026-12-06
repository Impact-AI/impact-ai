// SPDX-License-Identifier: Apache-2.0

package copyroutes_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/copyroutes"
	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/cover"
	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/forward"
	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/kube"
	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/kubesecret"
)

const (
	vendorKey   = "planted-vendor-key-0b7d41"
	vendorToken = "planted-url-token-6c19ae"
)

// kubeAPI is a Kubernetes API with the one Secret of the routes: a GET gives it with its resource version, and a merge
// patch that names a resource version is refused with 409 unless it is the current one, as the real server does.
type kubeAPI struct {
	mu      sync.Mutex
	data    string // base64
	version int
	paths   map[string]int
}

func (k *kubeAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.paths == nil {
		k.paths = map[string]int{}
	}
	k.paths[r.Method+" "+r.URL.Path]++
	if r.URL.Path != "/api/v1/namespaces/impact-ai/secrets/impact-forward-routes" {
		http.NotFound(w, r)
		return
	}
	switch r.Method {
	case http.MethodGet:
	case http.MethodPatch:
		var patch struct {
			Metadata struct {
				ResourceVersion string `json:"resourceVersion"`
			} `json:"metadata"`
			Data map[string]string `json:"data"`
		}
		body, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(body, &patch); err != nil || r.Header.Get("Content-Type") != "application/merge-patch+json" {
			http.Error(w, "bad", http.StatusBadRequest)
			return
		}
		if patch.Metadata.ResourceVersion != "" && patch.Metadata.ResourceVersion != strconv.Itoa(k.version) {
			http.Error(w, "conflict", http.StatusConflict)
			return
		}
		k.data = patch.Data["routes.json"]
		k.version++
	default:
		http.Error(w, "no", http.StatusMethodNotAllowed)
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]any{
		"metadata": map[string]any{"resourceVersion": strconv.Itoa(k.version)},
		"data":     map[string]string{"routes.json": k.data},
	})
}

func freePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port
}

type vendorRequest struct {
	method, path, query, auth string
	body                      []byte
}

func vendor(t *testing.T) (*httptest.Server, func() []vendorRequest) {
	t.Helper()
	var mu sync.Mutex
	var seen []vendorRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		seen = append(seen, vendorRequest{r.Method, r.URL.Path, r.URL.RawQuery, r.Header.Get("Authorization"), body})
		mu.Unlock()
		w.Header().Set("X-Vendor-Answer", "its-own")
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(`{"rate_by_service":{"service:a,env:":0.5}}`))
	}))
	t.Cleanup(srv.Close)
	return srv, func() []vendorRequest { mu.Lock(); defer mu.Unlock(); return append([]vendorRequest(nil), seen...) }
}

// TestCopyFromTheListToTheVendorAndBack walks what an admin's Copy does, with the real pieces and no cluster: the cover
// pod's webhook switches the pod of a listed workload, writes the route to the Secret through the API, the gateway
// reads it and starts the route, the workload's own request reaches the vendor unchanged, and a pod created after Stop
// copying keeps its own target while the gateway still serves the pod that was switched.
func TestCopyFromTheListToTheVendorAndBack(t *testing.T) {
	api := httptest.NewServer(&kubeAPI{})
	defer api.Close()
	store, err := kubesecret.New(kube.Config{Host: api.URL})
	if err != nil {
		t.Fatal(err)
	}
	port := freePort(t)
	book := &copyroutes.Book{Secrets: store, Namespace: "impact-ai", Name: "impact-forward-routes", Pool: copyroutes.Pool{First: port, Count: 1}}
	listStore := &cover.Store{}
	decider := &cover.Decider{Store: listStore, Instrumentation: "impact-ai/impact",
		Copy: &cover.Copier{Ports: book, Gateway: "http://impact-forward.impact-ai.svc"}}

	// The gateway: its routes come from the same Secret, through the API.
	logs := &strings.Builder{}
	log := slog.New(slog.NewJSONHandler(logs, nil))
	stats := forward.NewStats()
	manager := &forward.Manager{
		Fetch: func(ctx context.Context) ([]byte, error) {
			return copyroutes.Fetch(ctx, store, "impact-ai", "impact-forward-routes")
		},
		Interval: 20 * time.Millisecond,
		Options:  forward.Options{Queue: forward.NewQueue(forward.DefaultQueueBytes, stats), Stats: stats, Log: log},
		Log:      log,
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { manager.Run(ctx); close(done) }()
	defer func() { cancel(); <-done }()

	agent, agentSaw := vendor(t)
	podJSON := func(env string) cover.Review {
		var r cover.Review
		doc := `{"request":{"uid":"u","operation":"CREATE","namespace":"shop","object":{"metadata":{"name":"api-1","ownerReferences":[{"kind":"ReplicaSet","name":"api-5d79c8","controller":true}],"labels":{"pod-template-hash":"5d79c8"}},"spec":{"containers":[{"name":"app","env":[` + env + `]}]}}}}`
		if err := json.Unmarshal([]byte(doc), &r); err != nil {
			t.Fatal(err)
		}
		return r
	}
	pod := podJSON(fmt.Sprintf(`{"name":"DD_TRACE_AGENT_URL","value":%q}`, agent.URL+"/?token="+vendorToken))

	// Copy is on for the workload: the list names it.
	list, err := cover.ParseList([]byte(`{"schema":"impact.cover.v2","version":2,"automatic":true,"workloads":[],"copy":[{"namespace":"shop","kind":"Deployment","name":"api","scope":"all"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	listStore.Set(list)
	decision := decider.DecideContext(context.Background(), pod.Pod())
	if decision.Reason != cover.ReasonCopied || len(decision.Ops) == 0 {
		t.Fatalf("decision = %+v, want the pod switched", decision)
	}
	patched, ok := decision.Ops[0].Value.(string)
	if !ok || patched != fmt.Sprintf("http://impact-forward.impact-ai.svc:%d", port) {
		t.Fatalf("the exporter setting became %v", decision.Ops[0].Value)
	}
	if encoded, _ := json.Marshal(decision.Ops); strings.Contains(string(encoded), vendorToken) {
		t.Fatalf("the patch holds the original target: %s", encoded)
	}

	// The workload now sends to the gateway's address (the test reaches it on this machine); the agent receives the same
	// request, with the same key, and the workload gets the agent's own answer.
	deadline := time.Now().Add(5 * time.Second)
	for manager.Routes() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	send := func() *http.Response {
		req, _ := http.NewRequest(http.MethodPut, fmt.Sprintf("http://127.0.0.1:%d/v0.4/traces?probe=1", port), strings.NewReader("\x92\x90\x90 not msgpack the relay never reads"))
		req.Header.Set("Authorization", "Api-Key "+vendorKey)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("the gateway did not answer: %v", err)
		}
		return resp
	}
	resp := send()
	answer, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted || resp.Header.Get("X-Vendor-Answer") != "its-own" || !strings.Contains(string(answer), "rate_by_service") {
		t.Errorf("the workload got %d %q: want the agent's own answer", resp.StatusCode, answer)
	}
	saw := agentSaw()
	if len(saw) != 1 || saw[0].method != http.MethodPut || saw[0].path != "/v0.4/traces" || saw[0].query != "token="+vendorToken+"&probe=1" ||
		saw[0].auth != "Api-Key "+vendorKey || !strings.HasSuffix(string(saw[0].body), "the relay never reads") {
		t.Errorf("the agent saw %+v", saw)
	}

	// Stop copying: the entry leaves the list and a pod created now keeps its own target at once...
	list, _ = cover.ParseList([]byte(`{"schema":"impact.cover.v2","version":3,"automatic":true,"workloads":[],"copy":[]}`))
	listStore.Set(list)
	if d := decider.DecideContext(context.Background(), pod.Pod()); len(d.Ops) != 0 {
		t.Errorf("a pod created after Stop copying was switched: %+v", d.Ops)
	}
	// ... while the pod that was switched is still served.
	resp = send()
	resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted || len(agentSaw()) != 2 {
		t.Errorf("the switched pod was stranded: %d", resp.StatusCode)
	}

	// No vendor credential reached the Secret's path in clear, or a log.
	if strings.Contains(logs.String(), vendorKey) || strings.Contains(logs.String(), vendorToken) {
		t.Errorf("the gateway's log holds a vendor credential: %s", logs.String())
	}
	data, _ := copyroutes.Fetch(context.Background(), store, "impact-ai", "impact-forward-routes")
	if !strings.Contains(string(data), vendorToken) {
		t.Error("the original target is not in the one Secret that holds it")
	}
}
