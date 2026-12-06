// SPDX-License-Identifier: Apache-2.0

package cover

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/copyroutes"
)

// What Copy to impact.ai adds to a pod, besides the exporter setting it points at the gateway.
const (
	// CopyMarker is the annotation of a pod whose exporter setting was switched: the names of its routes, sorted. The
	// reporter counts such pods to say how many still point at the gateway.
	CopyMarker = "impact.ai/copy"
	// CopyLabel is the same as a label, for the uninstall script, which selects by label.
	CopyLabel      = "impact.ai/copy-switched"
	CopyLabelValue = "true"
)

// The variables Copy reads and may rewrite. They are the only environment variables whose value the cover pod keeps
// from a pod being created, and the value is used for the route and nowhere else: never logged, never sent to impact.ai.
const (
	envDatadogURL      = "DD_TRACE_AGENT_URL"
	envDatadogHost     = "DD_AGENT_HOST"
	envDatadogPort     = "DD_TRACE_AGENT_PORT"
	envTraceloop       = "TRACELOOP_BASE_URL"
	envPhoenix         = "PHOENIX_COLLECTOR_ENDPOINT"
	envOTLPTraces      = "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"
	envOTLP            = "OTEL_EXPORTER_OTLP_ENDPOINT"
	envOTLPProtocol    = "OTEL_EXPORTER_OTLP_PROTOCOL"
	envOTLPTracesProto = "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL"
)

// CopyVariables are the names whose values the webhook reads.
var CopyVariables = []string{envDatadogURL, envDatadogHost, envDatadogPort, envTraceloop, envPhoenix, envOTLPTraces, envOTLP, envOTLPProtocol, envOTLPTracesProto}

// EnvVar is one exporter variable of a container: its value when the pod template holds it, or only its name when the
// value comes from a reference (a Secret, a ConfigMap, a field of the pod).
type EnvVar struct {
	Index   int // position in the container's env list
	Name    string
	Value   string
	FromRef bool
}

// PodContainer is a container of the pod being created and its exporter variables.
type PodContainer struct {
	Index int
	Name  string
	Env   []EnvVar
	// HasEnv says the container has an env list at all (a JSON Patch cannot add to one that is not there).
	HasEnv bool
}

// envList decodes a container's env list into its exporter variables alone: the name of every other variable is read
// and dropped, and its value never leaves the decoder.
type envList struct {
	vars    []EnvVar
	present bool
}

func (l *envList) UnmarshalJSON(data []byte) error {
	*l = envList{}
	dec := json.NewDecoder(bytes.NewReader(data))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('[') {
		return nil
	}
	l.present = true
	for i := 0; dec.More(); i++ {
		var raw json.RawMessage
		if err := dec.Decode(&raw); err != nil {
			break
		}
		var head struct {
			Name string `json:"name"`
		}
		if json.Unmarshal(raw, &head) != nil || !slices.Contains(CopyVariables, head.Name) {
			continue
		}
		var full struct {
			Value     *string         `json:"value"`
			ValueFrom json.RawMessage `json:"valueFrom"`
		}
		if json.Unmarshal(raw, &full) != nil {
			continue
		}
		v := EnvVar{Index: i, Name: head.Name}
		if full.Value != nil && len(full.ValueFrom) == 0 {
			v.Value = *full.Value
		} else {
			v.FromRef = true
		}
		l.vars = append(l.vars, v)
	}
	return nil
}

// PortBook gives the port of a route on the gateway.
type PortBook interface {
	Port(ctx context.Context, spec copyroutes.Spec) (int, error)
}

// Copier switches a pod of a workload on the copy list: for each container whose tracer exports to a setting it knows,
// the setting is pointed at a route of the kit's gateway, which forwards to the original target first.
type Copier struct {
	Ports PortBook
	// Gateway is the gateway's address without a port: http://<release>-forward.<namespace>.svc.
	Gateway string
	Log     *slog.Logger
}

func (c *Copier) log() *slog.Logger {
	if c.Log != nil {
		return c.Log
	}
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

var envValuePath = regexp.MustCompile(`^/spec/containers/[0-9]+/env/[0-9]+/value$`)
var envAddPath = regexp.MustCompile(`^/spec/containers/[0-9]+/env/-$`)

// choice is what a container's setting asks of the gateway.
type choice struct {
	spec    copyroutes.Spec
	suffix  string // path the gateway URL ends with
	replace *EnvVar
	add     string // the variable to add when none is replaced
}

// why a container cannot be switched; the names are those of the inventory contract's cantCopy reasons.
const (
	whySecretRef = "secret_ref"
	whySocket    = "socket"
	whyWebhook   = "webhook"
)

func byName(env []EnvVar, name string) (EnvVar, bool) {
	for _, v := range env {
		if v.Name == name {
			return v, true
		}
	}
	return EnvVar{}, false
}

// choose picks the setting to switch, in this order: Datadog's agent address, Traceloop's base URL, Phoenix's collector
// endpoint, then OpenTelemetry's traces endpoint and endpoint. A setting that is not a literal address in the pod
// template is named by its reason and left alone.
func choose(env []EnvVar) (choice, string, bool) {
	if v, ok := byName(env, envDatadogURL); ok {
		target, why := httpTarget(v)
		if target == "" {
			return choice{}, why, false
		}
		return choice{spec: copyroutes.Spec{Protocol: "relay", Target: target, Decode: "datadog"}, replace: &v}, "", true
	}
	if host, ok := byName(env, envDatadogHost); ok {
		if host.FromRef {
			// Datadog's admission controller sets the host from the node's address: the cover pod cannot tell which
			// of the two webhooks acts last.
			return choice{}, whyWebhook, false
		}
		port := "8126"
		if p, ok := byName(env, envDatadogPort); ok && !p.FromRef && p.Value != "" {
			port = p.Value
		}
		target := "http://" + hostPort(host.Value, port)
		return choice{spec: copyroutes.Spec{Protocol: "relay", Target: target, Decode: "datadog"}, add: envDatadogURL}, "", true
	}
	if v, ok := byName(env, envTraceloop); ok {
		return otlpChoice(env, v, "traceloop", true)
	}
	if v, ok := byName(env, envPhoenix); ok {
		return otlpChoice(env, v, "phoenix", false)
	}
	if v, ok := byName(env, envOTLPTraces); ok {
		return otlpChoice(env, v, "otlp", false)
	}
	if v, ok := byName(env, envOTLP); ok {
		return otlpChoice(env, v, "otlp", true)
	}
	return choice{}, "", false
}

func hostPort(host, port string) string {
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		host = "[" + host + "]"
	}
	return host + ":" + port
}

// httpTarget reads a setting's value as an http(s) address.
func httpTarget(v EnvVar) (string, string) {
	if v.FromRef {
		return "", whySecretRef
	}
	u, err := url.Parse(v.Value)
	if err != nil || u.Host == "" {
		if strings.HasPrefix(v.Value, "unix:") || strings.HasPrefix(v.Value, "/") {
			return "", whySocket
		}
		return "", ""
	}
	if u.Scheme == "unix" {
		return "", whySocket
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", ""
	}
	return v.Value, ""
}

func otlpChoice(env []EnvVar, v EnvVar, source string, base bool) (choice, string, bool) {
	target, why := httpTarget(v)
	if target == "" {
		return choice{}, why, false
	}
	u, _ := url.Parse(target)
	protocol := "otlp-http"
	proto, ok := byName(env, envOTLPTracesProto)
	if !ok {
		proto, ok = byName(env, envOTLPProtocol)
	}
	switch {
	case ok && !proto.FromRef && strings.EqualFold(proto.Value, "grpc"):
		protocol = "otlp-grpc"
	case !ok && u.Port() == "4317":
		protocol = "otlp-grpc"
	}
	// An address that already ends with the traces path is the export URL itself; a tool's base URL gets its path from
	// the tool. A gRPC target is an address, with no path.
	suffix := ""
	if protocol == "otlp-grpc" {
		base = false
		target = (&url.URL{Scheme: u.Scheme, Host: u.Host}).String()
	} else if strings.HasSuffix(strings.TrimRight(u.Path, "/"), "/v1/traces") {
		base, suffix = false, "/v1/traces"
	} else if !base {
		// A traces endpoint that does not end with the traces path is still the whole URL the exporter posts to.
		suffix = ""
	}
	return choice{spec: copyroutes.Spec{Protocol: protocol, Target: target, Source: source, Base: base}, suffix: suffix, replace: &v}, "", true
}

// Patch returns the operations that switch the pod's exporter settings to the gateway, or none when nothing can be
// switched (the reason is logged by workload and variable name, never a value).
func (c *Copier) Patch(ctx context.Context, p Pod, e CopyEntry, workload string) []Op {
	log := c.log()
	if e.Scope != "all" {
		log.Warn("the copy scope is not applied by this kit; the workload is left alone", "workload", workload, "scope", e.Scope)
		return nil
	}
	var ops []Op
	var routes []string
	for _, ct := range p.Containers {
		ch, why, ok := choose(ct.Env)
		if !ok {
			if why != "" {
				log.Info("an exporter setting cannot be switched", "workload", workload, "container", oneLine(ct.Name), "reason", why)
			}
			continue
		}
		if ch.replace != nil && strings.HasPrefix(ch.replace.Value, c.Gateway+":") {
			continue // already points at the gateway
		}
		port, err := c.Ports.Port(ctx, ch.spec)
		if err != nil {
			log.Error("the route could not be made; the pod is left alone", "workload", workload, "container", oneLine(ct.Name), "error", oneLine(err.Error()))
			return nil
		}
		value := c.Gateway + ":" + strconv.Itoa(port) + ch.suffix
		base := fmt.Sprintf("/spec/containers/%d/env", ct.Index)
		switch {
		case ch.replace != nil:
			ops = append(ops, Op{Op: "replace", Path: fmt.Sprintf("%s/%d/value", base, ch.replace.Index), Value: value})
		case ct.HasEnv:
			ops = append(ops, Op{Op: "add", Path: base + "/-", Value: map[string]string{"name": ch.add, "value": value}})
		default:
			continue
		}
		routes = append(routes, ch.spec.Name())
	}
	if len(ops) == 0 {
		return nil
	}
	slices.Sort(routes)
	routes = slices.Compact(routes)
	ops = append(ops, copyMarkerOps(p, strings.Join(routes, ","))...)
	if err := ValidatePatch(ops); err != nil {
		log.Error("the copy patch was refused; the pod is admitted untouched", "workload", workload, "error", oneLine(err.Error()))
		return nil
	}
	log.Info("pod switched to the gateway", "workload", workload, "routes", routes)
	return ops
}

func copyMarkerOps(p Pod, routes string) []Op {
	var ops []Op
	if len(p.Annotations) == 0 {
		ops = append(ops, Op{Op: "add", Path: annotationsPath, Value: map[string]string{CopyMarker: routes}})
	} else {
		ops = append(ops, Op{Op: "add", Path: annotationsPath + "/" + escapePointer(CopyMarker), Value: routes})
	}
	if len(p.Labels) == 0 {
		return append(ops, Op{Op: "add", Path: labelsPath, Value: map[string]string{CopyLabel: CopyLabelValue}})
	}
	return append(ops, Op{Op: "add", Path: labelsPath + "/" + escapePointer(CopyLabel), Value: CopyLabelValue})
}

// isCopyOp says an operation belongs to Copy: an exporter setting, or the copy label.
func isCopyOp(op Op) bool {
	return op.Op == "replace" || envAddPath.MatchString(op.Path) ||
		op.Path == labelsPath+"/"+escapePointer(CopyLabel) ||
		(op.Path == labelsPath && labelsOnly(op.Value, CopyLabel))
}

func labelsOnly(v any, key string) bool {
	m, ok := v.(map[string]string)
	_, has := m[key]
	return ok && len(m) == 1 && has
}

// validateCopyOp allows what Copy changes: the value of an exporter variable (replace) or one added (DD_TRACE_AGENT_URL),
// to an in-cluster http address with no credential in it, and the copy label.
func validateCopyOp(op Op) error {
	switch {
	case op.Op == "replace" && envValuePath.MatchString(op.Path):
		return gatewayValue(op.Path, op.Value)
	case op.Op == "add" && envAddPath.MatchString(op.Path):
		m, ok := op.Value.(map[string]string)
		if !ok || len(m) != 2 || m["name"] != envDatadogURL {
			return fmt.Errorf("%s may add only %s", op.Path, envDatadogURL)
		}
		return gatewayValue(op.Path, m["value"])
	case op.Op == "add" && op.Path == labelsPath:
		if !labelsOnly(op.Value, CopyLabel) || op.Value.(map[string]string)[CopyLabel] != CopyLabelValue {
			return fmt.Errorf("%s must be added with the copy label and nothing else", op.Path)
		}
		return nil
	case op.Op == "add" && op.Path == labelsPath+"/"+escapePointer(CopyLabel):
		if value, ok := op.Value.(string); !ok || value != CopyLabelValue {
			return fmt.Errorf("%s must be added with the string %q", op.Path, CopyLabelValue)
		}
		return nil
	}
	return fmt.Errorf("operation %q on %q is not one the cover pod may make", op.Op, op.Path)
}

func gatewayValue(path string, v any) error {
	s, ok := v.(string)
	if !ok {
		return fmt.Errorf("%s must be set to a string", path)
	}
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "http" || u.Host == "" || u.User != nil || u.RawQuery != "" {
		return fmt.Errorf("%s must be set to an http address with no credential", path)
	}
	return nil
}
