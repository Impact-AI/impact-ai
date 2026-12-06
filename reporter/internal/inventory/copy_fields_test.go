// SPDX-License-Identifier: Apache-2.0

package inventory

import (
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/cover"
)

// configMapEnv is an environment variable whose value comes from a ConfigMap.
func configMapEnv(name, configMap, key string) func(obj) {
	return func(c obj) {
		appendTo(c, "env", obj{"name": name, "valueFrom": obj{"configMapKeyRef": obj{"name": configMap, "key": key}}})
	}
}

// switched marks a pod the way the cover pod does when it points the pod at the gateway.
func switched(routes string) podOpt {
	return func(p obj) {
		annotations, _ := p["metadata"].(obj)["annotations"].(obj)
		if annotations == nil {
			annotations = obj{}
			p["metadata"].(obj)["annotations"] = annotations
		}
		annotations[CopyMarkerAnnotation] = routes
	}
}

const (
	plantedAddress = "http://collector.obs.example:4318/?token=planted-address-token-88"
)

func copyCluster(t *testing.T) *fake {
	t.Helper()
	f := newFake(t)
	literal := template(nil, ctr("app", env("OTEL_EXPORTER_OTLP_ENDPOINT", plantedAddress), env("DD_AGENT_HOST_NOT", "x")))
	fromSecret := template(nil, ctr("app", secretEnv("TRACELOOP_BASE_URL", "traceloop", "url")))
	fromMap := template(nil, ctr("app", configMapEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "otel", "traces")))
	none := template(nil, ctr("app", env("LOG_LEVEL", "debug")))
	f.list(pathDeployments,
		deployment("shop", "api", 2, 2, literal),
		deployment("shop", "secret", 1, 1, fromSecret),
		deployment("shop", "map", 1, 1, fromMap),
		deployment("shop", "plain", 1, 1, none),
	)
	f.list(pathNamespaces, namespace("shop"))
	f.list(pathPods,
		replicaSetPod("shop", "api", "5d9c7b6f8d", "api-1", literal, switched("c-0123456789ab")),
		replicaSetPod("shop", "api", "5d9c7b6f8d", "api-2", literal),
	)
	return f
}

func TestTheCopyPathIsAbsentFromTheSnapshotUnlessAsked(t *testing.T) {
	got := encoded(t, copyCluster(t).snapshot(Options{}))
	for _, key := range []string{`"exporters"`, `"capabilities"`, `"copy"`, "podsToGateway"} {
		if strings.Contains(got, key) {
			t.Errorf("the copy path is off but the snapshot has %s", key)
		}
	}
}

func TestTheCopyPathReportsWhereEachExporterSettingComesFromAndHowManyPodsPointAtTheGateway(t *testing.T) {
	snap := copyCluster(t).snapshot(Options{Copy: &CopyOptions{GatewayReplicas: 2}})

	if c := snap.Reporter.Capabilities; c == nil || !slices.Contains(c.Modes, "copy") || !slices.Contains(c.Modes, "relay") ||
		c.GatewayReplicas != 2 || !slices.Contains(c.CoverSchemas, "impact.cover.v2") {
		t.Errorf("capabilities = %+v", c)
	}
	api := findWorkload(t, snap, "shop", "Deployment", "api")
	if want := []Exporter{{Variable: "OTEL_EXPORTER_OTLP_ENDPOINT", Source: "literal"}}; !reflect.DeepEqual(api.Containers[0].Exporters, want) {
		t.Errorf("api exporters = %+v", api.Containers[0].Exporters)
	}
	if api.Copy == nil || api.Copy.PodsToGateway != 1 || api.Copy.CantCopy != "" {
		t.Errorf("api copy = %+v, want one pod at the gateway", api.Copy)
	}
	secret := findWorkload(t, snap, "shop", "Deployment", "secret")
	if secret.Copy == nil || secret.Copy.CantCopy != "secret_ref" || secret.Copy.PodsToGateway != 0 {
		t.Errorf("secret copy = %+v, want it named secret_ref", secret.Copy)
	}
	configured := findWorkload(t, snap, "shop", "Deployment", "map")
	if configured.Copy == nil || configured.Copy.CantCopy != "config_map_ref" {
		t.Errorf("map copy = %+v, want it named config_map_ref", configured.Copy)
	}
	if plain := findWorkload(t, snap, "shop", "Deployment", "plain"); plain.Copy != nil || len(plain.Containers[0].Exporters) != 0 {
		t.Errorf("plain has nothing to report: %+v", plain)
	}

	// Names, never values: the address and its token are nowhere in the snapshot.
	text := encoded(t, snap)
	if strings.Contains(text, "collector.obs.example") || strings.Contains(text, "planted-address-token") {
		t.Errorf("the snapshot holds an exporter's address: %s", text)
	}
	var wire struct {
		Workloads []struct {
			Name string         `json:"name"`
			Copy map[string]any `json:"copy"`
		} `json:"workloads"`
	}
	if err := json.Unmarshal([]byte(text), &wire); err != nil {
		t.Fatal(err)
	}
	for _, w := range wire.Workloads {
		if w.Name == "api" && w.Copy["podsToGateway"] != float64(1) {
			t.Errorf("api's copy on the wire = %v", w.Copy)
		}
	}
}

// The reporter's list of exporter variables is the cover pod's, in the order the cover pod prefers.
func TestTheReporterAndTheCoverPodNameTheSameExporterVariables(t *testing.T) {
	var fromCover []string
	for _, name := range cover.CopyVariables {
		if !strings.HasSuffix(name, "_PORT") && !strings.HasSuffix(name, "_PROTOCOL") {
			fromCover = append(fromCover, name)
		}
	}
	a, b := slices.Clone(fromCover), slices.Clone(ExporterVariables)
	slices.Sort(a)
	slices.Sort(b)
	if !slices.Equal(a, b) {
		t.Errorf("the cover pod reads %v, the reporter reports %v", a, b)
	}
}
