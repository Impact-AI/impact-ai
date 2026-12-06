// SPDX-License-Identifier: Apache-2.0

package awscloud

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// AWS's published Signature Version 4 test "get-vanilla": the signature of a GET of / on example.amazonaws.com.
func TestSignMatchesTheDocumentedVector(t *testing.T) {
	req, _ := http.NewRequest(http.MethodGet, "https://example.amazonaws.com/", nil)
	c := Credentials{AccessKeyID: "AKIDEXAMPLE", SecretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY"}
	Sign(req, nil, c, "us-east-1", "service", time.Date(2015, 8, 30, 12, 36, 0, 0, time.UTC))
	want := "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, " +
		"Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
	if got := req.Header.Get("Authorization"); got != want {
		t.Fatalf("got %s\nwant %s", got, want)
	}
}

func TestSignAddsTheSessionTokenToTheSignedHeaders(t *testing.T) {
	req, _ := http.NewRequest(http.MethodPost, "https://sts.eu-west-1.amazonaws.com/", nil)
	Sign(req, []byte("x"), Credentials{AccessKeyID: "A", SecretAccessKey: "S", SessionToken: "T"}, "eu-west-1", "sts", time.Now())
	if !strings.Contains(req.Header.Get("Authorization"), "SignedHeaders=host;x-amz-date;x-amz-security-token") {
		t.Fatal(req.Header.Get("Authorization"))
	}
}

func getenv(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

func TestChainOrder(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "credentials")
	_ = os.WriteFile(file, []byte("[default]\naws_access_key_id = FILEKEY\naws_secret_access_key = filesecret\n[work]\naws_access_key_id = WORKKEY\naws_secret_access_key = worksecret\naws_session_token = tok\n"), 0o600)
	imds := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut:
			_, _ = io.WriteString(w, "token")
		case r.Header.Get("X-aws-ec2-metadata-token") != "token":
			w.WriteHeader(401)
		case strings.HasSuffix(r.URL.Path, "/security-credentials/"):
			_, _ = io.WriteString(w, "role\n")
		default:
			_, _ = io.WriteString(w, `{"AccessKeyId":"IMDSKEY","SecretAccessKey":"imdssecret","Token":"imdstoken"}`)
		}
	}))
	defer imds.Close()
	cases := []struct {
		name string
		env  map[string]string
		want string
	}{
		{"environment", map[string]string{"AWS_ACCESS_KEY_ID": "ENVKEY", "AWS_SECRET_ACCESS_KEY": "s", "AWS_SHARED_CREDENTIALS_FILE": file}, "ENVKEY"},
		{"file default", map[string]string{"AWS_SHARED_CREDENTIALS_FILE": file}, "FILEKEY"},
		{"file profile", map[string]string{"AWS_SHARED_CREDENTIALS_FILE": file, "AWS_PROFILE": "work"}, "WORKKEY"},
		{"instance profile", map[string]string{"AWS_SHARED_CREDENTIALS_FILE": filepath.Join(dir, "none")}, "IMDSKEY"},
	}
	for _, c := range cases {
		got, err := (&Chain{Getenv: getenv(c.env), IMDS: imds.URL}).Credentials(context.Background())
		if err != nil || got.AccessKeyID != c.want {
			t.Errorf("%s: %+v %v", c.name, got, err)
		}
	}
	if _, err := (&Chain{Getenv: getenv(map[string]string{"AWS_SHARED_CREDENTIALS_FILE": filepath.Join(dir, "none")}), IMDS: "http://127.0.0.1:1"}).Credentials(context.Background()); err != ErrNoCredentials {
		t.Errorf("want ErrNoCredentials, got %v", err)
	}
}

func TestContainerCredentials(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "secret-token" {
			w.WriteHeader(403)
			return
		}
		_, _ = io.WriteString(w, `{"AccessKeyId":"TASKKEY","SecretAccessKey":"s","Token":"t"}`)
	}))
	defer server.Close()
	env := map[string]string{"AWS_CONTAINER_CREDENTIALS_FULL_URI": server.URL, "AWS_CONTAINER_AUTHORIZATION_TOKEN": "secret-token"}
	got, err := (&Chain{Getenv: getenv(env)}).Credentials(context.Background())
	if err != nil || got.AccessKeyID != "TASKKEY" || got.SessionToken != "t" {
		t.Fatalf("%+v %v", got, err)
	}
}

func fakeAWS(t *testing.T, handler func(target string, body map[string]any) (int, string)) *Client {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 Credential=AKID/") {
			w.WriteHeader(403)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		target := r.Header.Get("X-Amz-Target")
		if target == "" {
			target = "sts:" + string(raw)
		}
		status, answer := handler(target, body)
		w.WriteHeader(status)
		_, _ = io.WriteString(w, answer)
	}))
	t.Cleanup(server.Close)
	return &Client{
		Region:   "eu-west-1",
		Chain:    &Chain{Getenv: getenv(map[string]string{"AWS_ACCESS_KEY_ID": "AKID", "AWS_SECRET_ACCESS_KEY": "s"})},
		Endpoint: func(string) string { return server.URL + "/" },
	}
}

func TestSecretsManagerCalls(t *testing.T) {
	var seen []string
	c := fakeAWS(t, func(target string, body map[string]any) (int, string) {
		seen = append(seen, target)
		switch target {
		case "secretsmanager.GetSecretValue":
			if body["SecretId"] == "missing" {
				return 400, `{"__type":"ResourceNotFoundException","message":"Secrets Manager can't find the specified secret."}`
			}
			return 200, `{"SecretString":"{\"a\":\"b\"}","ARN":"arn:aws:secretsmanager:eu-west-1:123456789012:secret:x-AbCdEf"}`
		case "secretsmanager.CreateSecret":
			return 200, `{"ARN":"arn:aws:secretsmanager:eu-west-1:123456789012:secret:x-AbCdEf"}`
		case "secretsmanager.DeleteSecret":
			if body["ForceDeleteWithoutRecovery"] != true {
				return 400, `{}`
			}
			return 200, `{}`
		case "secretsmanager.PutSecretValue":
			return 200, `{}`
		}
		if strings.HasPrefix(target, "sts:Action=GetCallerIdentity") {
			return 200, `{"GetCallerIdentityResponse":{"GetCallerIdentityResult":{"Account":"123456789012"}}}`
		}
		return 400, `{}`
	})
	ctx := context.Background()
	if value, arn, err := c.GetSecret(ctx, "x"); err != nil || value != `{"a":"b"}` || !strings.HasSuffix(arn, "x-AbCdEf") {
		t.Fatal(value, arn, err)
	}
	if _, _, err := c.GetSecret(ctx, "missing"); !IsNotFound(err) {
		t.Fatal(err)
	}
	if arn, err := c.CreateSecret(ctx, "x", "{}"); err != nil || arn == "" {
		t.Fatal(arn, err)
	}
	if err := c.PutSecret(ctx, "x", "{}"); err != nil {
		t.Fatal(err)
	}
	if err := c.DeleteSecret(ctx, "x"); err != nil {
		t.Fatal(err)
	}
	if id, err := c.AccountID(ctx); err != nil || id != "123456789012" {
		t.Fatal(id, err)
	}
}
