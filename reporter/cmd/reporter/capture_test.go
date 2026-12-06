// SPDX-License-Identifier: Apache-2.0

package main

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func envMap(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

func TestParseCapture(t *testing.T) {
	ok := map[string]string{"IMPACT_CAPTURE_FORWARD_ENDPOINT": "http://gateway.impact-ai.svc:4318", "IMPACT_CAPTURE_WORKLOADS": "shop/assistant, ml/agent"}
	cfg, err := parseCapture(nil, envMap(ok), io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Workloads) != 2 || cfg.Workloads[1].Namespace != "ml" || cfg.Workloads[1].Name != "agent" || cfg.Content || cfg.Listen != defaultCaptureListen {
		t.Fatalf("%+v", cfg)
	}
	if cfg, err = parseCapture([]string{"--content"}, envMap(ok), io.Discard); err != nil || !cfg.Content {
		t.Fatalf("%+v %v", cfg, err)
	}

	for name, tc := range map[string]struct {
		args []string
		env  map[string]string
		want string
	}{
		"no endpoint":         {nil, map[string]string{"IMPACT_CAPTURE_WORKLOADS": "a/b"}, "forward-endpoint"},
		"no workload":         {nil, map[string]string{"IMPACT_CAPTURE_FORWARD_ENDPOINT": "http://g:4318"}, "at least one workload"},
		"a pattern":           {nil, map[string]string{"IMPACT_CAPTURE_FORWARD_ENDPOINT": "http://g:4318", "IMPACT_CAPTURE_WORKLOADS": "shop/*"}, "namespace/name"},
		"a namespace alone":   {nil, map[string]string{"IMPACT_CAPTURE_FORWARD_ENDPOINT": "http://g:4318", "IMPACT_CAPTURE_WORKLOADS": "shop"}, "namespace/name"},
		"not on the loopback": {[]string{"--listen", "0.0.0.0:4318"}, ok, "loopback"},
		"a pod address":       {[]string{"--listen", "192.0.2.7:4318"}, ok, "loopback"},
	} {
		if _, err := parseCapture(tc.args, envMap(tc.env), io.Discard); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: error %v, want one naming %q", name, err, tc.want)
		}
	}
}

// The command end to end: OBI's batch in, the allowed spans at the gateway, the numbers on the health page.
func TestRunCaptureFiltersAndForwards(t *testing.T) {
	var got atomic.Value
	gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got.Store(string(b))
		_, _ = io.WriteString(w, "{}")
	}))
	defer gw.Close()
	free := func() string {
		srv := httptest.NewServer(nil)
		defer srv.Close()
		return strings.TrimPrefix(srv.URL, "http://")
	}
	listen, health := free(), free()

	ctx, cancel := context.WithCancel(context.Background())
	var stderr bytes.Buffer
	done := make(chan int, 1)
	go func() {
		done <- runCapture(ctx, []string{"--listen", listen, "--health-listen", health}, envMap(map[string]string{
			"IMPACT_CAPTURE_FORWARD_ENDPOINT": gw.URL, "IMPACT_CAPTURE_WORKLOADS": "shop/assistant",
		}), io.Discard, &stderr, deps{})
	}()
	waitFor(t, func() bool {
		resp, err := http.Get("http://" + health + "/readyz")
		if err != nil {
			return false
		}
		resp.Body.Close()
		return resp.StatusCode == 200
	})

	body, err := os.ReadFile("../../internal/capture/testdata/obi-batch.json")
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.Post("http://"+listen+"/v1/traces", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("status %d", resp.StatusCode)
	}
	sent, _ := got.Load().(string)
	if !strings.Contains(sent, `"impact.source.route"`) || strings.Contains(sent, "sk-live") || strings.Contains(sent, "pinecone") {
		t.Fatalf("the gateway received %s", sent)
	}
	counts, err := http.Get("http://" + health + "/counts")
	if err != nil {
		t.Fatal(err)
	}
	defer counts.Body.Close()
	b, _ := io.ReadAll(counts.Body)
	if !strings.Contains(string(b), `"Kept":4`) || !strings.Contains(string(b), `"Forwarded":1`) {
		t.Fatalf("counts %s", b)
	}

	cancel()
	select {
	case code := <-done:
		if code != 0 {
			t.Fatalf("exit %d: %s", code, stderr.String())
		}
	case <-time.After(15 * time.Second):
		t.Fatal("did not stop")
	}
	if strings.Contains(stderr.String(), "sk-live") {
		t.Fatal("a planted key reached the log")
	}
}

func TestRunCaptureUsageError(t *testing.T) {
	var stderr bytes.Buffer
	if code := runCapture(context.Background(), nil, envMap(nil), io.Discard, &stderr, deps{}); code != 2 || !strings.Contains(stderr.String(), "reporter capture:") {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	var out bytes.Buffer
	if code := runCapture(context.Background(), []string{"--version"}, envMap(nil), &out, io.Discard, deps{}); code != 0 || !strings.HasPrefix(out.String(), "impact-capture ") {
		t.Fatalf("exit %d: %s", code, out.String())
	}
}

func waitFor(t *testing.T, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if ok() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("timed out")
}
