// SPDX-License-Identifier: Apache-2.0

package cover

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"time"
	"unicode"
)

// Pod is the part of a pod being created that the decision reads. Annotations and Labels hold every key the pod has
// (the patch depends on whether it has any annotation at all); only the values of the keys the decision reads matter.
type Pod struct {
	Namespace   string
	Labels      map[string]string
	Annotations map[string]string
	Owners      []OwnerRef
	// Containers hold the exporter settings of each container, for a workload that is copied.
	Containers []PodContainer
	// DryRun marks a request that changes nothing: it is answered the same but not announced.
	DryRun bool
}

// Why a pod was or was not annotated.
const (
	ReasonCovered    = "covered"
	ReasonNoList     = "no list"
	ReasonAnnotated  = "already annotated"
	ReasonOptOut     = "opted out"
	ReasonNotListed  = "not listed"
	ReasonNoWorkload = "no workload"
	ReasonRefused    = "patch refused"
	// ReasonCopied: the pod's exporter setting now points at the gateway. ReasonNotCopied: the workload is listed to
	// be copied and the pod was left alone, the reason logged.
	ReasonCopied    = "copied"
	ReasonNotCopied = "not copied"
)

// Op is one operation of an RFC 6902 JSON Patch. The cover pod adds, and replaces the value of an exporter setting.
type Op struct {
	Op    string `json:"op"`
	Path  string `json:"path"`
	Value any    `json:"value"`
}

// Decision is what to do with a pod: Ops is empty unless Reason is ReasonCovered.
type Decision struct {
	Ops      []Op
	Workload Workload
	Reason   string
}

// Decider decides, for a pod being created, which annotations to add.
type Decider struct {
	Store *Store
	// Instrumentation is the value of the inject annotation: "<namespace>/<name>" of the Instrumentation resource.
	Instrumentation string
	// Copy switches the workloads of the list's copy entries to the kit's gateway. Nil leaves them alone.
	Copy *Copier
	Now  func() time.Time
	Log  *slog.Logger
}

func (d *Decider) log() *slog.Logger {
	if d.Log != nil {
		return d.Log
	}
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func (d *Decider) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}

// optedOut: the pod has the annotation with any value but "false" (as the server reads it), or the label with any
// value (the webhook's object selector skips such pods already).
func optedOut(p Pod) bool {
	if value, ok := p.Annotations[OptOut]; ok && !strings.EqualFold(value, "false") {
		return true
	}
	_, ok := p.Labels[OptOut]
	return ok
}

// Decide acts only when all of these hold: a list is loaded and automatic coverage is on; the pod does not ask for
// injection itself (no inject-* annotation); nothing opts it out; the workload it belongs to is in the list. Anything
// else leaves the pod alone.
func (d *Decider) Decide(p Pod) Decision { return d.DecideContext(context.Background(), p) }

// DecideContext is Decide with the request's context, which bounds the write of a new copy route.
func (d *Decider) DecideContext(ctx context.Context, p Pod) Decision {
	if d == nil || d.Store == nil || !d.Store.Active() {
		return Decision{Reason: ReasonNoList}
	}
	for key := range p.Annotations {
		if strings.HasPrefix(key, InjectPrefix) {
			return d.left(p, Decision{Reason: ReasonAnnotated})
		}
	}
	if optedOut(p) {
		return d.left(p, Decision{Reason: ReasonOptOut})
	}
	candidates := Candidates(p.Owners, p.Labels)
	if len(candidates) == 0 {
		return d.left(p, Decision{Reason: ReasonNoWorkload})
	}
	for _, c := range candidates {
		e, ok := d.Store.Lookup(p.Namespace, c.Kind, c.Name)
		if !ok {
			if copyEntry, listed := d.Store.LookupCopy(p.Namespace, c.Kind, c.Name); listed && d.Copy != nil {
				if ops := d.Copy.Patch(ctx, p, copyEntry, name(p.Namespace, c)); len(ops) > 0 {
					return Decision{Ops: ops, Workload: c, Reason: ReasonCopied}
				}
				return Decision{Workload: c, Reason: ReasonNotCopied}
			}
			continue
		}
		ops := d.patch(p, e)
		if err := ValidatePatch(ops); err != nil {
			d.log().Error("the cover patch was refused; the pod is admitted untouched", "workload", name(p.Namespace, c), "error", oneLine(err.Error()))
			return Decision{Workload: c, Reason: ReasonRefused}
		}
		level := slog.LevelInfo
		if p.DryRun {
			level = slog.LevelDebug
		}
		d.log().Log(context.Background(), level, "pod covered", "workload", name(p.Namespace, c))
		return Decision{Ops: ops, Workload: c, Reason: ReasonCovered}
	}
	return d.left(p, Decision{Reason: ReasonNotListed})
}

// name is how the log names a workload: namespace/kind/name, on one line.
func name(namespace string, w Workload) string {
	return oneLine(namespace + "/" + w.Kind + "/" + w.Name)
}

// oneLine keeps a value taken from an admission request on one line of the log. Mutating admission runs before the API
// server validates the object, so a request can carry a line break in a name; the reporter logs JSON, which escapes
// it, and oneLine holds each entry to one line whatever the handler: line breaks first (the form code scanning knows),
// then every other control character and Unicode's line and paragraph separators.
func oneLine(value string) string {
	value = strings.ReplaceAll(strings.ReplaceAll(value, "\n", " "), "\r", " ")
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' {
			return ' '
		}
		return r
	}, value)
}

// left logs why a pod was left alone, with names only.
func (d *Decider) left(p Pod, dec Decision) Decision {
	d.log().Debug("pod left alone", "namespace", oneLine(p.Namespace), "reason", dec.Reason)
	return dec
}

type addition struct{ key, value string }

// patch builds the additions for a listed workload: the inject annotation of its language, the container to limit it
// to and the C library when the entry says so (Python and .NET) (never over a value the pod already has), the marker, and the marker as
// a label.
func (d *Decider) patch(p Pod, e Entry) []Op {
	inject := InjectPython
	switch e.Lang {
	case "node":
		inject = InjectNode
	case "java":
		inject = InjectJava
	case "dotnet":
		inject = InjectDotnet
	}
	adds := []addition{{inject, d.Instrumentation}}
	if _, has := p.Annotations[ContainerNames]; e.Container != "" && !has {
		adds = append(adds, addition{ContainerNames, e.Container})
	}
	if _, has := p.Annotations[PythonPlatform]; e.Lang == "python" && e.Musl && !has {
		adds = append(adds, addition{PythonPlatform, "musl"})
	}
	if _, has := p.Annotations[DotnetRuntime]; e.Lang == "dotnet" && e.Musl && !has {
		adds = append(adds, addition{DotnetRuntime, DotnetMusl})
	}
	adds = append(adds, addition{Marker, d.now().UTC().Format(time.RFC3339)})

	ops := make([]Op, 0, len(adds)+1)
	if len(p.Annotations) == 0 {
		// JSON Patch cannot add a member to an object that is not there: add the whole object.
		all := make(map[string]string, len(adds))
		for _, a := range adds {
			all[a.key] = a.value
		}
		ops = append(ops, Op{Op: "add", Path: annotationsPath, Value: all})
	} else {
		for _, a := range adds {
			ops = append(ops, Op{Op: "add", Path: annotationsPath + "/" + escapePointer(a.key), Value: a.value})
		}
	}
	if len(p.Labels) == 0 {
		return append(ops, Op{Op: "add", Path: labelsPath, Value: map[string]string{MarkerLabel: MarkerLabelValue}})
	}
	return append(ops, Op{Op: "add", Path: labelsPath + "/" + escapePointer(MarkerLabel), Value: MarkerLabelValue})
}

const (
	annotationsPath = "/metadata/annotations"
	labelsPath      = "/metadata/labels"
)

// escapePointer escapes a key for a JSON Pointer (RFC 6901).
func escapePointer(key string) string {
	return strings.ReplaceAll(strings.ReplaceAll(key, "~", "~0"), "/", "~1")
}

var allowedKeys = []string{InjectPython, InjectNode, InjectJava, InjectDotnet, ContainerNames, PythonPlatform, DotnetRuntime, Marker}

// allowedKey says the cover pod may add the annotation. CopyMarker is not in allowedKeys, which the uninstall script
// strips: a pod switched to the gateway cannot be switched back in place, so the script names such pods and waits for
// them instead of taking the mark off.
func allowedKey(key string) bool {
	if key == CopyMarker {
		return true
	}
	for _, k := range allowedKeys {
		if k == key {
			return true
		}
	}
	return false
}

// ValidatePatch checks that the operations touch nothing but the annotations of the cover pod and its marker label: only
// `add`, only the annotations object (with those keys inside) or one of those annotations, and the labels object with
// the marker label as its only member or the marker label itself. The decision builds nothing else; this is the guard
// that keeps a mistake in it from changing a customer's pod in any other way.
func ValidatePatch(ops []Op) error {
	for _, op := range ops {
		if isCopyOp(op) {
			if err := validateCopyOp(op); err != nil {
				return err
			}
			continue
		}
		if op.Op != "add" {
			return fmt.Errorf("operation %q is not allowed: only add", op.Op)
		}
		if op.Path == labelsPath {
			all, ok := op.Value.(map[string]string)
			if !ok || len(all) != 1 || all[MarkerLabel] != MarkerLabelValue {
				return fmt.Errorf("%s must be added with the marker label %s=%s and nothing else", op.Path, MarkerLabel, MarkerLabelValue)
			}
			continue
		}
		if op.Path == labelsPath+"/"+escapePointer(MarkerLabel) {
			if value, ok := op.Value.(string); !ok || value != MarkerLabelValue {
				return fmt.Errorf("%s must be added with the string %q", op.Path, MarkerLabelValue)
			}
			continue
		}
		if op.Path == annotationsPath {
			all, ok := op.Value.(map[string]string)
			if !ok {
				return fmt.Errorf("%s must be added with a map of annotations", op.Path)
			}
			for key := range all {
				if !allowedKey(key) {
					return fmt.Errorf("annotation %q is not one the cover pod may add", key)
				}
			}
			continue
		}
		allowed := false
		for _, key := range append(allowedKeys[:len(allowedKeys):len(allowedKeys)], CopyMarker) {
			if op.Path == annotationsPath+"/"+escapePointer(key) {
				if _, ok := op.Value.(string); !ok {
					return fmt.Errorf("%s must be added with a string", op.Path)
				}
				allowed = true
				break
			}
		}
		if !allowed {
			return fmt.Errorf("path %q is not one the cover pod may change", op.Path)
		}
	}
	return nil
}

// MarshalPatch encodes operations as the JSON Patch the API server expects.
func MarshalPatch(ops []Op) ([]byte, error) {
	if ops == nil {
		ops = []Op{}
	}
	return json.Marshal(ops)
}
