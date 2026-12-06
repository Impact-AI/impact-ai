// SPDX-License-Identifier: Apache-2.0

package capture

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/relay/otlp"
)

// gateway is the kit's gateway as the receiver sees it: it records what it is sent.
type gateway struct {
	mu     sync.Mutex
	bodies [][]byte
	paths  []string
	types  []string
	auth   []string
	status int
}

func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	g.mu.Lock()
	g.bodies = append(g.bodies, b)
	g.paths = append(g.paths, r.URL.Path)
	g.types = append(g.types, r.Header.Get("Content-Type"))
	g.auth = append(g.auth, r.Header.Get("Authorization"))
	status := g.status
	g.mu.Unlock()
	if status == 0 {
		status = 200
	}
	w.WriteHeader(status)
	_, _ = io.WriteString(w, "{}")
}

func newReceiver(t *testing.T, g *gateway, o Options) (*Receiver, *httptest.Server) {
	t.Helper()
	gw := httptest.NewServer(g)
	t.Cleanup(gw.Close)
	r := &Receiver{Endpoint: gw.URL, Options: o}
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)
	return r, srv
}

func post(t *testing.T, url, contentType, encoding string, body []byte) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, url+"/v1/traces", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", contentType)
	if encoding != "" {
		req.Header.Set("Content-Encoding", encoding)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

func batchBytes(t *testing.T) []byte {
	t.Helper()
	b, err := os.ReadFile("testdata/obi-batch.json")
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestReceiverForwardsWhatIsKeptAndNoKey(t *testing.T) {
	g := &gateway{}
	r, srv := newReceiver(t, g, Options{Workloads: shop})
	resp := post(t, srv.URL, "application/json", "", batchBytes(t))
	if resp.StatusCode != 200 {
		t.Fatalf("status %d", resp.StatusCode)
	}
	if len(g.bodies) != 1 || g.paths[0] != "/v1/traces" || g.types[0] != "application/json" || g.auth[0] != "" {
		t.Fatalf("gateway got paths %v types %v auth %v", g.paths, g.types, g.auth)
	}
	sent, err := otlp.Unmarshal(g.bodies[0])
	if err != nil {
		t.Fatal(err)
	}
	if n := len(spansOf(sent)); n != 4 {
		t.Fatalf("%d spans forwarded, want 4", n)
	}
	if strings.Contains(string(g.bodies[0]), "sk-live") {
		t.Fatal("a planted key reached the gateway")
	}
	c := r.Counts()
	if c.Seen != 12 || c.Kept != 4 || c.Forwarded != 1 || c.Failed != 0 {
		t.Fatalf("%+v", c)
	}
}

func TestReceiverReadsGzip(t *testing.T) {
	var zipped bytes.Buffer
	zw := gzip.NewWriter(&zipped)
	_, _ = zw.Write(batchBytes(t))
	_ = zw.Close()
	g := &gateway{}
	_, srv := newReceiver(t, g, Options{Workloads: shop})
	if resp := post(t, srv.URL, "application/json; charset=utf-8", "gzip", zipped.Bytes()); resp.StatusCode != 200 || len(g.bodies) != 1 {
		t.Fatalf("status %d, %d batches", resp.StatusCode, len(g.bodies))
	}
}

func TestReceiverForwardsNothingWhenNothingIsKept(t *testing.T) {
	g := &gateway{}
	r, srv := newReceiver(t, g, Options{Workloads: []Workload{{Namespace: "none", Name: "none"}}})
	if resp := post(t, srv.URL, "application/json", "", batchBytes(t)); resp.StatusCode != 200 {
		t.Fatalf("status %d", resp.StatusCode)
	}
	if len(g.bodies) != 0 {
		t.Fatal("a batch with nothing to keep was forwarded")
	}
	if c := r.Counts(); c.NotChosen != 6 || c.Forwarded != 0 {
		t.Fatalf("%+v", c)
	}
}

func TestReceiverAsksForARetryWhenTheGatewayIsDown(t *testing.T) {
	for _, status := range []int{503, 401} {
		g := &gateway{status: status}
		r, srv := newReceiver(t, g, Options{Workloads: shop})
		if resp := post(t, srv.URL, "application/json", "", batchBytes(t)); resp.StatusCode != 503 {
			t.Fatalf("gateway %d: status %d, want 503", status, resp.StatusCode)
		}
		if c := r.Counts(); c.Failed != 1 {
			t.Fatalf("%+v", c)
		}
	}
}

func TestReceiverRefusesWhatItCannotRead(t *testing.T) {
	g := &gateway{}
	r, srv := newReceiver(t, g, Options{})
	for name, tc := range map[string]struct {
		contentType, encoding string
		body                  string
		want                  int
	}{
		"protobuf":      {"application/x-protobuf", "", "\x0a\x00", 415},
		"not OTLP":      {"application/json", "", "[1,2", 400},
		"unknown codec": {"application/json", "br", "{}", 400},
		"broken gzip":   {"application/json", "gzip", "plain", 400},
	} {
		if resp := post(t, srv.URL, tc.contentType, tc.encoding, []byte(tc.body)); resp.StatusCode != tc.want {
			t.Errorf("%s: status %d, want %d", name, resp.StatusCode, tc.want)
		}
	}
	if len(g.bodies) != 0 || r.Counts().Unreadable != 4 {
		t.Fatalf("%d batches forwarded, %+v", len(g.bodies), r.Counts())
	}
}

func TestReceiverServesOnlyPostTraces(t *testing.T) {
	_, srv := newReceiver(t, &gateway{}, Options{})
	for path, want := range map[string]int{"/v1/traces": 405, "/v1/logs": 404, "/": 404} {
		resp, err := http.Get(srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != want {
			t.Errorf("GET %s: %d, want %d", path, resp.StatusCode, want)
		}
	}
}
