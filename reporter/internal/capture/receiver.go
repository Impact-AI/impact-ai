// SPDX-License-Identifier: Apache-2.0

package capture

import (
	"bytes"
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/relay/otlp"
)

const (
	// MaxBodyBytes bounds a request as it arrives and once it is decompressed.
	MaxBodyBytes = 32 << 20
	forwardWait  = 10 * time.Second
)

// Receiver is the OTLP/HTTP receiver OBI exports to: POST /v1/traces with JSON. What it keeps goes on, as OTLP/JSON, to
// the kit's gateway, which adds the cluster and holds the key; this pod never has one.
type Receiver struct {
	// Endpoint is the gateway's base URL, for example http://impact-ai-gateway.impact-ai.svc:4318.
	Endpoint string
	Options  Options
	Client   *http.Client
	Log      *slog.Logger

	mu    sync.Mutex
	total Stats
	// Unreadable counts requests that could not be read (not JSON, a body too large or broken).
	unreadable int
	forwarded  int
	failed     int
}

// Counts are the numbers of a receiver, for its health page and its log.
type Counts struct {
	Stats
	Unreadable int
	Forwarded  int
	Failed     int
}

// Counts returns what the receiver has done so far.
func (r *Receiver) Counts() Counts {
	r.mu.Lock()
	defer r.mu.Unlock()
	return Counts{Stats: r.total, Unreadable: r.unreadable, Forwarded: r.forwarded, Failed: r.failed}
}

// ServeHTTP answers POST /v1/traces. A request it cannot read is answered 400 or 415 (OBI does not retry those); a batch
// the gateway did not take is answered 503, which an OTLP exporter retries.
func (r *Receiver) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.URL.Path != "/v1/traces" {
		http.NotFound(w, req)
		return
	}
	if req.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	if mt, _, _ := strings.Cut(req.Header.Get("Content-Type"), ";"); strings.TrimSpace(strings.ToLower(mt)) != "application/json" {
		r.count(func() { r.unreadable++ })
		http.Error(w, "OTLP/JSON only: set OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/json", http.StatusUnsupportedMediaType)
		return
	}
	body, err := readBody(req)
	if err != nil {
		r.count(func() { r.unreadable++ })
		http.Error(w, "unreadable body", http.StatusBadRequest)
		return
	}
	traces, err := otlp.Unmarshal(body)
	if err != nil {
		r.count(func() { r.unreadable++ })
		http.Error(w, "not OTLP/JSON", http.StatusBadRequest)
		return
	}
	kept, st := Filter(traces, r.Options)
	r.count(func() { r.total.Add(st) })
	if len(kept.ResourceSpans) > 0 {
		out, err := otlp.Marshal(kept)
		if err == nil {
			err = r.forward(req.Context(), out)
		}
		if err != nil {
			r.count(func() { r.failed++ })
			if r.Log != nil {
				r.Log.Warn("the gateway did not take a batch", "error", err.Error())
			}
			http.Error(w, "gateway unavailable", http.StatusServiceUnavailable)
			return
		}
		r.count(func() { r.forwarded++ })
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = io.WriteString(w, "{}")
}

func (r *Receiver) count(f func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	f()
}

func (r *Receiver) forward(ctx context.Context, body []byte) error {
	u, err := url.JoinPath(r.Endpoint, "v1/traces")
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, forwardWait)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	client := r.Client
	if client == nil {
		client = http.DefaultClient
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("post: %w", err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("status %d", resp.StatusCode)
	}
	return nil
}

func readBody(req *http.Request) ([]byte, error) {
	var src io.Reader = http.MaxBytesReader(nil, req.Body, MaxBodyBytes)
	switch strings.ToLower(strings.TrimSpace(req.Header.Get("Content-Encoding"))) {
	case "", "identity":
	case "gzip":
		zr, err := gzip.NewReader(src)
		if err != nil {
			return nil, err
		}
		src = zr
	default:
		return nil, fmt.Errorf("content encoding")
	}
	b, err := io.ReadAll(io.LimitReader(src, MaxBodyBytes+1))
	if err != nil {
		return nil, err
	}
	if len(b) > MaxBodyBytes {
		return nil, fmt.Errorf("too large")
	}
	return b, nil
}
