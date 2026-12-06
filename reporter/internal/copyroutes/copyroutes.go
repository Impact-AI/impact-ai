// SPDX-License-Identifier: Apache-2.0

// Package copyroutes is the book of the routes that Copy to impact.ai needs: one route for each distinct original
// target of a switched workload. The cover pod writes it and the forward gateway reads it, and both do so through one
// Secret of the kit's namespace, because an original target can hold a vendor's token and must never leave the cluster
// or sit in a ConfigMap, a pod's environment or a log.
//
// A route is named by what it carries (protocol, target, tool), so every workload that exports to the same backend
// shares one route, and the route's port comes from a pool the chart opens on the gateway's Service. A route is never
// given another target and never removed: a pod that was switched earlier keeps pointing at its port, so the gateway
// keeps forwarding for it until the pod is replaced, whatever the list says now (Stop copying never strands a pod).
//
// The Secret is the only thing this package reaches. The role the chart gives the cover pod and the gateway names that
// one Secret: get for the gateway, get and patch for the cover pod. Nothing here reads a pod, a ConfigMap or another
// Secret.
package copyroutes

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"sync"

	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/kube"
	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/kubesecret"
)

// Key is the entry of the Secret that holds the routes document.
const Key = "routes.json"

// ErrPoolFull is returned when every port of the pool is taken by another route.
var ErrPoolFull = errors.New("copyroutes: every port of the pool is used by another route")

// Spec is what a route carries; its fields are the route fields of the gateway's routes document.
type Spec struct {
	// Protocol is otlp-http, otlp-grpc or relay.
	Protocol string
	// Target is the original address, which can hold a token.
	Target string
	// Source is the tool whose OTLP an OTLP route carries; Decode is the decoder of a relay route.
	Source string
	Decode string
	// Base says an otlp-http target is a base URL the tool appends its own paths to.
	Base bool
}

// Name is the route's name: the same Spec always has the same name, and the name reveals nothing of the target.
func (s Spec) Name() string {
	sum := sha256.Sum256([]byte(fmt.Sprintf("%s\x00%s\x00%s\x00%s\x00%t", s.Protocol, s.Target, s.Source, s.Decode, s.Base)))
	return "c-" + hex.EncodeToString(sum[:6])
}

// Pool is the ports the gateway may listen on for copy routes: First to First+Count-1.
type Pool struct{ First, Count int }

// Secrets is the part of the Secret store the book uses.
type Secrets interface {
	Get(ctx context.Context, namespace, name string) (*kubesecret.Secret, error)
	Patch(ctx context.Context, namespace, name string, p kubesecret.Patch) error
}

type route struct {
	Name     string `json:"name"`
	Listen   string `json:"listen"`
	Protocol string `json:"protocol"`
	Target   string `json:"target"`
	Base     bool   `json:"base,omitempty"`
	Source   string `json:"source,omitempty"`
	Decode   string `json:"decode,omitempty"`
}

type document struct {
	Routes []route `json:"routes"`
}

func parse(data []byte) (document, error) {
	var doc document
	if len(bytes.TrimSpace(data)) == 0 {
		return doc, nil
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		return document{}, errors.New("copyroutes: the routes document is not valid JSON")
	}
	return doc, nil
}

func portOf(listen string) int {
	var port int
	if _, err := fmt.Sscanf(listen, ":%d", &port); err != nil {
		return 0
	}
	return port
}

// Fetch reads the routes document the gateway starts routes from. A Secret without routes gives an empty document.
func Fetch(ctx context.Context, secrets Secrets, namespace, name string) ([]byte, error) {
	secret, err := secrets.Get(ctx, namespace, name)
	if err != nil {
		return nil, err
	}
	return secret.Data[Key], nil
}

// Book hands out the port of a route, writing a new route to the Secret first. It is safe for concurrent use, and for
// several cover pods at once: a change is a compare-and-set on the Secret's resource version, and a lost race reads
// the Secret again.
type Book struct {
	Secrets   Secrets
	Namespace string
	Name      string
	Pool      Pool

	mu    sync.Mutex
	ports map[string]int // route name -> port, as last read or written
}

const attempts = 4

// Port returns the port of the route for spec on the gateway, adding the route when no pod was switched to its target
// before. A route that is already known costs no request.
func (b *Book) Port(ctx context.Context, spec Spec) (int, error) {
	name := spec.Name()
	b.mu.Lock()
	port, known := b.ports[name]
	b.mu.Unlock()
	if known {
		return port, nil
	}
	var last error
	for range attempts {
		port, err := b.add(ctx, spec, name)
		if err == nil {
			return port, nil
		}
		var status *kube.StatusError
		if !errors.As(err, &status) || status.Code != http.StatusConflict {
			return 0, err
		}
		last = err
	}
	return 0, last
}

func (b *Book) add(ctx context.Context, spec Spec, name string) (int, error) {
	secret, err := b.Secrets.Get(ctx, b.Namespace, b.Name)
	if err != nil {
		return 0, err
	}
	doc, err := parse(secret.Data[Key])
	if err != nil {
		return 0, err
	}
	used := map[int]bool{}
	ports := make(map[string]int, len(doc.Routes)+1)
	for _, r := range doc.Routes {
		p := portOf(r.Listen)
		ports[r.Name] = p
		used[p] = true
		if r.Name == name {
			b.remember(ports)
			return p, nil
		}
	}
	port := 0
	for p := b.Pool.First; p < b.Pool.First+b.Pool.Count; p++ {
		if !used[p] {
			port = p
			break
		}
	}
	if port == 0 {
		b.remember(ports)
		return 0, ErrPoolFull
	}
	doc.Routes = append(doc.Routes, route{Name: name, Listen: fmt.Sprintf(":%d", port), Protocol: spec.Protocol,
		Target: spec.Target, Base: spec.Base, Source: spec.Source, Decode: spec.Decode})
	sort.Slice(doc.Routes, func(i, j int) bool { return doc.Routes[i].Name < doc.Routes[j].Name })
	data, err := json.Marshal(doc)
	if err != nil {
		return 0, err
	}
	if err := b.Secrets.Patch(ctx, b.Namespace, b.Name, kubesecret.Patch{
		ResourceVersion: secret.ResourceVersion,
		Data:            map[string]*[]byte{Key: &data},
	}); err != nil {
		return 0, err
	}
	ports[name] = port
	b.remember(ports)
	return port, nil
}

func (b *Book) remember(ports map[string]int) {
	b.mu.Lock()
	b.ports = ports
	b.mu.Unlock()
}
