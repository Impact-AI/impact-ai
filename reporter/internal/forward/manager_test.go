// SPDX-License-Identifier: Apache-2.0

package forward

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

// routes is a routes document that changes while the manager runs.
type routes struct {
	mu   sync.Mutex
	data string
	err  error
}

func (r *routes) set(data string, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.data, r.err = data, err
}

func (r *routes) fetch(context.Context) ([]byte, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return []byte(r.data), r.err
}

func routeDoc(entries ...string) string { return `{"routes":[` + strings.Join(entries, ",") + `]}` }

func routeJSON(name, target string) string {
	return fmt.Sprintf(`{"name":%q,"listen":"127.0.0.1:0","protocol":"otlp-http","source":"vendor","target":%q}`, name, target)
}

func newManager(t *testing.T, doc *routes) (*Manager, *syncBuffer) {
	t.Helper()
	logs := &syncBuffer{}
	log := slog.New(slog.NewJSONHandler(logs, nil))
	stats := NewStats()
	m := &Manager{Fetch: doc.fetch, Options: Options{Queue: NewQueue(DefaultQueueBytes, stats), Stats: stats, Log: log}, Log: log}
	t.Cleanup(m.Close)
	return m, logs
}

func post(t *testing.T, addr, path, key string) int {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, "http://"+addr+path, strings.NewReader("{}"))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", key)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	return resp.StatusCode
}

func TestARouteAddedWhileTheGatewayRunsForwardsAtOnceAndOneThatLeavesKeepsRunning(t *testing.T) {
	vendor := newRecorder(t, nil)
	doc := &routes{}
	m, logs := newManager(t, doc)

	// No route yet: an empty Secret is not an error.
	for _, empty := range []string{"", `{"routes":[]}`} {
		doc.set(empty, nil)
		if err := m.Sync(context.Background()); err != nil || m.Routes() != 0 {
			t.Fatalf("Sync(%q) = %v with %d routes", empty, err, m.Routes())
		}
	}

	doc.set(routeDoc(routeJSON("c-one", vendor.srv.URL+"/v1/traces?token="+plantedToken)), nil)
	if err := m.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	if code := post(t, m.Addr("c-one"), "/v1/traces", "Api-Key "+plantedKey); code != http.StatusOK {
		t.Fatalf("status = %d", code)
	}
	got := vendor.requests()
	if len(got) != 1 || got[0].Header.Get("Authorization") != "Api-Key "+plantedKey || got[0].Query != "token="+plantedToken {
		t.Fatalf("the vendor saw %+v, want the workload's own header and the original target", got)
	}

	// A second route appears; the first is dropped from the document and still forwards.
	other := newRecorder(t, nil)
	doc.set(routeDoc(routeJSON("c-two", other.srv.URL+"/v1/traces")), nil)
	if err := m.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	if m.Routes() != 2 {
		t.Errorf("routes = %d, want 2: a route that leaves the document keeps running for the pods switched to it", m.Routes())
	}
	if code := post(t, m.Addr("c-one"), "/v1/traces", "k"); code != http.StatusOK {
		t.Errorf("the first route answered %d after it left the document", code)
	}
	if code := post(t, m.Addr("c-two"), "/v1/traces", "k"); code != http.StatusOK || len(other.requests()) != 1 {
		t.Errorf("the second route answered %d", code)
	}
	if out := logs.String(); strings.Contains(out, plantedToken) || strings.Contains(out, plantedKey) {
		t.Errorf("the log holds a vendor credential: %s", out)
	}
}

// freeAddr returns a loopback address that nothing listens on now, so that a test never depends on a fixed port that
// another test binary, or another run on the same machine, may hold.
func freeAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	if err := ln.Close(); err != nil {
		t.Fatal(err)
	}
	return addr
}

func TestARouteThatChangesIsRestartedWithItsNewTarget(t *testing.T) {
	first, second := newRecorder(t, nil), newRecorder(t, nil)
	doc := &routes{}
	m, _ := newManager(t, doc)
	listen := freeAddr(t)
	doc.set(routeDoc(`{"name":"c-one","listen":"`+listen+`","protocol":"otlp-http","source":"v","target":"`+first.srv.URL+`"}`), nil)
	if err := m.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	doc.set(routeDoc(`{"name":"c-one","listen":"`+listen+`","protocol":"otlp-http","source":"v","target":"`+second.srv.URL+`"}`), nil)
	if err := m.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	if post(t, m.Addr("c-one"), "/", "k"); len(first.requests()) != 0 || len(second.requests()) != 1 {
		t.Errorf("first saw %d, second saw %d", len(first.requests()), len(second.requests()))
	}
}

func TestARouteRestartedManyTimesOnTheSameAddressAlwaysBindsIt(t *testing.T) {
	recorders := []*recorder{newRecorder(t, nil), newRecorder(t, nil)}
	doc := &routes{}
	m, _ := newManager(t, doc)
	listen := freeAddr(t)
	for i := 0; i < 40; i++ {
		target := recorders[i%2].srv.URL
		doc.set(routeDoc(`{"name":"c-one","listen":"`+listen+`","protocol":"otlp-http","source":"v","target":"`+target+`"}`), nil)
		if err := m.Sync(context.Background()); err != nil {
			t.Fatalf("restart %d: %v", i, err)
		}
	}
	if code := post(t, m.Addr("c-one"), "/", "k"); code != http.StatusOK {
		t.Errorf("the route answered %d after its restarts", code)
	}
}

// A route stopped before its goroutine has served (what a loaded machine does) has let go of its address when stop
// returns: the restart of a route on the same address binds it at once, never "address already in use".
func TestAStoppedRouteHasLetGoOfItsAddressWhenStopReturnsEvenBeforeItServed(t *testing.T) {
	vendor := newRecorder(t, nil)
	m, _ := newManager(t, &routes{})
	m.serve = func(srv *http.Server, ln net.Listener) error {
		time.Sleep(50 * time.Millisecond)
		return srv.Serve(ln)
	}
	listen := freeAddr(t)
	rt, err := ParseRoutes([]byte(routeDoc(`{"name":"c-one","listen":"` + listen + `","protocol":"otlp-http","source":"v","target":"` + vendor.srv.URL + `"}`)))
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		live, err := m.start(rt[0])
		if err != nil {
			t.Fatalf("start %d: %v", i, err)
		}
		m.stop(live)
	}
}

func TestADocumentThatCannotBeReadKeepsTheRoutesThatRun(t *testing.T) {
	vendor := newRecorder(t, nil)
	doc := &routes{}
	m, _ := newManager(t, doc)
	doc.set(routeDoc(routeJSON("c-one", vendor.srv.URL)), nil)
	if err := m.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	for name, bad := range map[string]*routes{
		"the API is down":        {err: errors.New("connection refused")},
		"the document is bad":    {data: `{"routes":[{"name":"x"`},
		"a route is not a route": {data: routeDoc(`{"name":"c-x","listen":"127.0.0.1:0","protocol":"smtp","target":"http://x"}`)},
	} {
		m.Fetch = bad.fetch
		if err := m.Sync(context.Background()); err == nil {
			t.Errorf("%s: no error", name)
		}
		if m.Routes() != 1 {
			t.Errorf("%s: routes = %d, want the one that runs", name, m.Routes())
		}
	}
}

func TestOneRouteThatCannotListenDoesNotStopTheOthers(t *testing.T) {
	vendor := newRecorder(t, nil)
	taken := newRecorder(t, nil)
	doc := &routes{}
	m, _ := newManager(t, doc)
	doc.set(routeDoc(
		fmt.Sprintf(`{"name":"c-a","listen":%q,"protocol":"otlp-http","source":"v","target":%q}`, strings.TrimPrefix(taken.srv.URL, "http://"), vendor.srv.URL),
		routeJSON("c-b", vendor.srv.URL)), nil)
	err := m.Sync(context.Background())
	if err == nil || !strings.Contains(err.Error(), "c-a") {
		t.Errorf("err = %v, want the route that could not start named", err)
	}
	if m.Addr("c-b") == "" {
		t.Error("the second route did not start")
	}
}

func TestRunPicksUpANewRouteAndStopsCleanly(t *testing.T) {
	vendor := newRecorder(t, nil)
	doc := &routes{}
	m, _ := newManager(t, doc)
	m.Interval = 10 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { m.Run(ctx); close(done) }()
	doc.set(routeDoc(routeJSON("c-one", vendor.srv.URL)), nil)
	deadline := time.Now().Add(5 * time.Second)
	for m.Addr("c-one") == "" && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if m.Addr("c-one") == "" {
		t.Fatal("the route never started")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return")
	}
	if m.Routes() != 0 {
		t.Errorf("routes = %d after Run returned", m.Routes())
	}
}
