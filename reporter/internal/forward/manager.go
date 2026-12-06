// SPDX-License-Identifier: Apache-2.0

package forward

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"
)

// DefaultSyncInterval is how often a Manager reads its routes again. A switched pod starts sending within seconds of
// its admission, so the routes are read much more often than a mounted Secret refreshes.
const DefaultSyncInterval = 2 * time.Second

// Manager keeps the gateway's listeners in step with a routes document that changes while it runs: Copy to impact.ai
// adds a route when the first workload that exports to a new backend is switched. A route is started when it appears
// and restarted when it changes; a route that leaves the document keeps running (a pod switched earlier still sends to
// it), so only a restart of the gateway removes one.
type Manager struct {
	// Fetch reads the routes document: nil or empty means no routes.
	Fetch    func(ctx context.Context) ([]byte, error)
	Interval time.Duration
	Options  Options
	Log      *slog.Logger
	// Synced is called after every sync that read and applied the document.
	Synced func()

	// serve runs a route's server on its listener; nil is the server's own Serve. A test delays it, to start a route
	// whose goroutine has not run yet when the route is stopped.
	serve func(*http.Server, net.Listener) error

	mu      sync.Mutex
	started map[string]*liveRoute
}

type liveRoute struct {
	route  Route
	server *http.Server
	addr   string
	ln     net.Listener
	// served is closed when Serve has returned, which is when the server has let go of the listener.
	served chan struct{}
}

func sameRoute(a, b Route) bool {
	return a.Name == b.Name && a.Listen == b.Listen && a.Protocol == b.Protocol && a.Target == b.Target &&
		a.Base == b.Base && a.Source == b.Source && a.Decode == b.Decode
}

func (m *Manager) log() *slog.Logger {
	if m.Log != nil {
		return m.Log
	}
	return slog.New(slog.DiscardHandler)
}

// ParseRoutesOrNone is ParseRoutes for a document that may hold no route yet.
func ParseRoutesOrNone(data []byte) ([]Route, error) {
	if len(bytes.TrimSpace(data)) == 0 {
		return nil, nil
	}
	var doc struct {
		Routes []json.RawMessage `json:"routes"`
	}
	if err := json.Unmarshal(data, &doc); err == nil && len(doc.Routes) == 0 {
		return nil, nil
	}
	return ParseRoutes(data)
}

// Sync reads the routes once and starts or restarts what changed. It returns the routes that could not be started, as
// one error that names them and never a target; the routes that could are running.
func (m *Manager) Sync(ctx context.Context) error {
	data, err := m.Fetch(ctx)
	if err != nil {
		return fmt.Errorf("read the routes: %w", err)
	}
	routes, err := ParseRoutesOrNone(data)
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.started == nil {
		m.started = map[string]*liveRoute{}
	}
	var problems []error
	for _, rt := range routes {
		if live, ok := m.started[rt.Name]; ok {
			if sameRoute(live.route, rt) {
				continue
			}
			m.stop(live)
			delete(m.started, rt.Name)
		}
		live, err := m.start(rt)
		if err != nil {
			problems = append(problems, fmt.Errorf("route %s: %w", rt.Name, err))
			continue
		}
		m.started[rt.Name] = live
	}
	if len(problems) == 0 && m.Synced != nil {
		m.Synced()
	}
	return errors.Join(problems...)
}

func (m *Manager) start(rt Route) (*liveRoute, error) {
	h, err := NewHandler(rt, m.Options)
	if err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp", rt.Listen)
	if err != nil {
		return nil, err
	}
	srv := NewServer(h, m.log())
	served := make(chan struct{})
	go func() {
		defer close(served)
		serve := m.serve
		if serve == nil {
			serve = (*http.Server).Serve
		}
		if err := serve(srv, ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			m.log().Error("a route stopped", "route", rt.Name, "error", err)
		}
	}()
	// The backend is named by its host alone, because the target can hold a token.
	m.log().Info("route started", "route", rt.Name, "listen", ln.Addr().String(), "protocol", string(rt.Protocol), "backend", rt.TargetHost())
	return &liveRoute{route: rt, server: srv, addr: ln.Addr().String(), ln: ln, served: served}, nil
}

func (m *Manager) stop(l *liveRoute) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = l.server.Shutdown(ctx)
	// Shutdown closes the listeners the server tracks, but a Serve that has not started yet tracks none, so the
	// listener is closed here too, and the address is free only when Serve has returned: a restart on the same
	// address binds it at once.
	_ = l.ln.Close()
	<-l.served
}

// Addr returns the address a route listens on, or "" when it is not running.
func (m *Manager) Addr(name string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if l, ok := m.started[name]; ok {
		return l.addr
	}
	return ""
}

// Routes is how many routes run.
func (m *Manager) Routes() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.started)
}

// Run syncs until the context ends, then lets the requests in flight finish. A failed sync is logged once for each
// distinct message and the routes that run keep running.
func (m *Manager) Run(ctx context.Context) {
	interval := m.Interval
	if interval <= 0 {
		interval = DefaultSyncInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	last := ""
	for {
		if err := m.Sync(ctx); err != nil && ctx.Err() == nil {
			if msg := err.Error(); msg != last {
				m.log().Warn("the routes could not all be applied; the routes that run keep running", "error", err)
				last = msg
			}
		} else if err == nil {
			last = ""
		}
		select {
		case <-ctx.Done():
			m.Close()
			return
		case <-ticker.C:
		}
	}
}

// Close stops every route, waiting for the requests in flight.
func (m *Manager) Close() {
	m.mu.Lock()
	defer m.mu.Unlock()
	var wg sync.WaitGroup
	for name, l := range m.started {
		wg.Add(1)
		go func() { defer wg.Done(); m.stop(l) }()
		delete(m.started, name)
	}
	wg.Wait()
}
