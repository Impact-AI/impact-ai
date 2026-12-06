// SPDX-License-Identifier: Apache-2.0

package exchange

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/awscloud"
)

// fakeSecretsManager keeps one secret in memory and answers the four calls the store makes.
type fakeSecretsManager struct {
	mu      sync.Mutex
	value   *string
	deleted bool
}

func (f *fakeSecretsManager) client(t *testing.T) *awscloud.Client {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		switch strings.TrimPrefix(r.Header.Get("X-Amz-Target"), "secretsmanager.") {
		case "GetSecretValue":
			if f.value == nil {
				w.WriteHeader(400)
				_, _ = io.WriteString(w, `{"__type":"ResourceNotFoundException","message":"not found"}`)
				return
			}
			out, _ := json.Marshal(map[string]string{"SecretString": *f.value, "ARN": "arn:aws:secretsmanager:eu-west-1:123456789012:secret:impact-ai/ingest-AbCdEf"})
			_, _ = w.Write(out)
		case "CreateSecret", "PutSecretValue":
			v := body["SecretString"].(string)
			f.value = &v
			_, _ = io.WriteString(w, `{"ARN":"arn:aws:secretsmanager:eu-west-1:123456789012:secret:impact-ai/ingest-AbCdEf"}`)
		case "DeleteSecret":
			f.value, f.deleted = nil, true
			_, _ = io.WriteString(w, `{}`)
		default:
			w.WriteHeader(400)
		}
	}))
	t.Cleanup(server.Close)
	return &awscloud.Client{
		Region: "eu-west-1",
		Chain: &awscloud.Chain{Getenv: func(k string) string {
			return map[string]string{"AWS_ACCESS_KEY_ID": "AKID", "AWS_SECRET_ACCESS_KEY": "s"}[k]
		}},
		Endpoint: func(string) string { return server.URL + "/" },
	}
}

const awsToken = "impactinstall_dev_abcdefghijklmnopqrstuvwxyz0123456789ABCD"

func awsIngest(t *testing.T, status int, answer string, seen *[]byte) string {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		*seen, _ = io.ReadAll(r.Body)
		w.WriteHeader(status)
		_, _ = io.WriteString(w, answer)
	}))
	t.Cleanup(server.Close)
	return server.URL
}

func TestAnInstallOfAnAWSTargetKeepsTheKeyInTheCustomersSecretAndSendsItsHash(t *testing.T) {
	fake := &fakeSecretsManager{}
	store := &AWSStore{Client: fake.client(t), Name: "impact-ai/ingest"}
	if err := store.Ensure(context.Background()); err != nil || !strings.HasSuffix(store.ARN, "ingest-AbCdEf") {
		t.Fatal(err, store.ARN)
	}
	var sent []byte
	url := awsIngest(t, 200, `{"installId":"i1","keyId":"k1","productId":"p1","autoCover":false,"replayed":false}`, &sent)
	res := Run(context.Background(), Options{
		Endpoint: url, ProductID: "p1", Token: awsToken, ChartVersion: "0.4.0",
		Target: &Target{Kind: "aws", AccountID: "123456789012", Region: "eu-west-1"}, SecretName: "impact-ai/ingest", Secrets: store,
	})
	if res.Outcome != Exchanged {
		t.Fatalf("%+v", res)
	}
	var request map[string]any
	if err := json.Unmarshal(sent, &request); err != nil {
		t.Fatal(err)
	}
	if _, has := request["cluster"]; has {
		t.Error("an AWS install names no cluster")
	}
	target := request["target"].(map[string]any)
	if target["kind"] != "aws" || target["accountId"] != "123456789012" || target["region"] != "eu-west-1" {
		t.Errorf("target %v", target)
	}
	var doc awsDocument
	_ = json.Unmarshal([]byte(*fake.value), &doc)
	if !strings.HasPrefix(doc.IngestKey, "impact_dev_") || doc.PendingKey != "" {
		t.Errorf("secret %s", *fake.value)
	}
	// Impact AI receives the key's hash only.
	if strings.Contains(string(sent), doc.IngestKey) || !strings.Contains(string(sent), lookupHash(doc.IngestKey)) {
		t.Error("the request must carry the key's hash and never the key")
	}
	again := Run(context.Background(), Options{
		Endpoint: url, ProductID: "p1", Token: awsToken, Target: &Target{Kind: "aws", AccountID: "123456789012", Region: "eu-west-1"},
		SecretName: "impact-ai/ingest", Secrets: store,
	})
	if again.Outcome != Skipped {
		t.Errorf("the same token again must do nothing, got %+v", again)
	}
}

func TestARefusedFirstInstallLeavesNoSecretInTheAccount(t *testing.T) {
	fake := &fakeSecretsManager{}
	store := &AWSStore{Client: fake.client(t), Name: "impact-ai/ingest"}
	if err := store.Ensure(context.Background()); err != nil {
		t.Fatal(err)
	}
	var sent []byte
	url := awsIngest(t, 409, `{"code":"token_used","message":"This install command was already used. Create a new one in Cover your AI."}`, &sent)
	res := Run(context.Background(), Options{
		Endpoint: url, ProductID: "p1", Token: awsToken, Target: &Target{Kind: "aws", AccountID: "123456789012", Region: "eu-west-1"},
		SecretName: "impact-ai/ingest", Secrets: store,
	})
	if res.Outcome != Refused || res.Code != "token_used" {
		t.Fatalf("%+v", res)
	}
	if !fake.deleted || fake.value != nil {
		t.Error("the secret the command made must be gone")
	}
}

func TestAKubernetesInstallStillNamesItsCluster(t *testing.T) {
	var o Options
	o.ClusterUID, o.ProductID, o.ChartVersion = "uid", "p", "1"
	raw, err := o.body("dev", "impact_dev_"+strings.Repeat("a", 43))
	if err != nil || !strings.Contains(string(raw), `"cluster":{"uid":"uid"`) || strings.Contains(string(raw), `"target"`) {
		t.Fatal(string(raw), err)
	}
}
