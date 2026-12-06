// SPDX-License-Identifier: Apache-2.0

package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/capture"
)

const (
	defaultCaptureListen = "127.0.0.1:4318"
	defaultCaptureHealth = ":8083"
	captureCountsEvery   = time.Minute
)

// captureConfig is the configuration of the capture command. Every flag has an environment fallback; a flag wins.
type captureConfig struct {
	Listen      string
	Health      string
	Forward     string
	Content     bool
	Workloads   []capture.Workload
	ShowVersion bool
}

func parseCapture(args []string, getenv func(string) string, stderr io.Writer) (captureConfig, error) {
	str := func(fallback, name string) string {
		if v := getenv(name); v != "" {
			return v
		}
		return fallback
	}
	fs := flag.NewFlagSet("reporter capture", flag.ContinueOnError)
	fs.SetOutput(stderr)
	listen := fs.String("listen", str(defaultCaptureListen, "IMPACT_CAPTURE_LISTEN"), "loopback address OBI exports OTLP/JSON traces to; only this pod can reach it (env IMPACT_CAPTURE_LISTEN)")
	health := fs.String("health-listen", str(defaultCaptureHealth, "IMPACT_CAPTURE_HEALTH_LISTEN"), "address for /healthz, /readyz and /counts (env IMPACT_CAPTURE_HEALTH_LISTEN)")
	forward := fs.String("forward-endpoint", str("", "IMPACT_CAPTURE_FORWARD_ENDPOINT"), "base URL of the kit's gateway the kept spans go to (env IMPACT_CAPTURE_FORWARD_ENDPOINT)")
	workloads := fs.String("workloads", str("", "IMPACT_CAPTURE_WORKLOADS"), "the chosen workloads, as namespace/name separated by commas; spans of any other are dropped (env IMPACT_CAPTURE_WORKLOADS)")
	content := fs.Bool("content", getenv("IMPACT_CAPTURE_CONTENT") == "true", "keep prompts and answers, marked seen on the network: payload capture was chosen (env IMPACT_CAPTURE_CONTENT=true)")
	showVersion := fs.Bool("version", false, "print the version and exit")
	if err := fs.Parse(args); err != nil {
		return captureConfig{}, err
	}
	cfg := captureConfig{Listen: *listen, Health: *health, Forward: *forward, Content: *content, ShowVersion: *showVersion}
	if cfg.ShowVersion {
		return cfg, nil
	}
	var problems []error
	if u, err := url.Parse(cfg.Forward); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		problems = append(problems, fmt.Errorf("forward-endpoint: want http(s)://host[:port], got %q (set --forward-endpoint or IMPACT_CAPTURE_FORWARD_ENDPOINT)", cfg.Forward))
	}
	if host, _, err := net.SplitHostPort(cfg.Listen); err != nil || !isLoopback(host) {
		problems = append(problems, fmt.Errorf("listen: want a loopback address such as %s, got %q: nothing but this pod may post spans here", defaultCaptureListen, cfg.Listen))
	}
	for _, item := range strings.Split(*workloads, ",") {
		if item = strings.TrimSpace(item); item == "" {
			continue
		}
		ns, name, ok := strings.Cut(item, "/")
		if !ok || ns == "" || name == "" || strings.Contains(name, "/") || strings.ContainsAny(item, "*? ") {
			problems = append(problems, fmt.Errorf("workloads: want namespace/name, got %q", item))
			continue
		}
		cfg.Workloads = append(cfg.Workloads, capture.Workload{Namespace: ns, Name: name})
	}
	if len(cfg.Workloads) == 0 && len(problems) == 0 {
		problems = append(problems, errors.New("workloads: name at least one workload as namespace/name: capture without a chosen workload is not run"))
	}
	if len(problems) > 0 {
		return captureConfig{}, errors.Join(problems...)
	}
	return cfg, nil
}

// runCapture is the `capture` command: the filter between OBI and the gateway, run in the pod of the network capture
// DaemonSet. It returns the exit code: 0 after a clean shutdown, 1 when it cannot start, 2 for a usage error.
func runCapture(ctx context.Context, args []string, getenv func(string) string, stdout, stderr io.Writer, _ deps) int {
	cfg, err := parseCapture(args, getenv, stderr)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		fmt.Fprintln(stderr, "reporter capture:", err)
		return 2
	}
	if cfg.ShowVersion {
		fmt.Fprintf(stdout, "impact-capture %s\n", version)
		return 0
	}
	log := slog.New(slog.NewJSONHandler(stderr, nil))
	recv := &capture.Receiver{
		Endpoint: cfg.Forward,
		Options:  capture.Options{Content: cfg.Content, Workloads: cfg.Workloads},
		Client:   &http.Client{Timeout: 15 * time.Second},
		Log:      log,
	}
	otlpLn, err := net.Listen("tcp", cfg.Listen)
	if err != nil {
		log.Error("cannot listen for OBI", "address", cfg.Listen, "error", err)
		return 1
	}
	healthLn, err := net.Listen("tcp", cfg.Health)
	if err != nil {
		log.Error("cannot listen for health probes", "address", cfg.Health, "error", err)
		_ = otlpLn.Close()
		return 1
	}
	var ready readiness
	servers := []*http.Server{
		{Handler: http.MaxBytesHandler(recv, 2*capture.MaxBodyBytes), ReadHeaderTimeout: 5 * time.Second},
		{Handler: captureHealth(&ready, recv), ReadHeaderTimeout: 5 * time.Second},
	}
	failed := make(chan error, len(servers))
	for i, ln := range []net.Listener{otlpLn, healthLn} {
		go func() {
			if err := servers[i].Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
				failed <- err
			}
		}()
	}
	log.Info("capture started", "version", version, "listen", otlpLn.Addr().String(), "health", healthLn.Addr().String(),
		"forwardTo", copyHost(cfg.Forward), "workloads", len(cfg.Workloads), "content", cfg.Content)
	ready.set()

	ticker := time.NewTicker(captureCountsEvery)
	defer ticker.Stop()
	var last capture.Counts
	code := 0
loop:
	for {
		select {
		case <-ctx.Done():
			break loop
		case err := <-failed:
			log.Error("capture stopped", "error", err)
			code = 1
			break loop
		case <-ticker.C:
			if now := recv.Counts(); now != last {
				log.Info("capture counts", "counts", now)
				last = now
			}
		}
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for _, s := range servers {
		_ = s.Shutdown(shutdown)
	}
	log.Info("capture stopped", "counts", recv.Counts())
	return code
}

// captureHealth serves /healthz, /readyz and /counts: numbers only.
func captureHealth(ready *readiness, recv *capture.Receiver) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/", healthHandler(ready))
	mux.HandleFunc("/counts", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(recv.Counts())
	})
	return mux
}
