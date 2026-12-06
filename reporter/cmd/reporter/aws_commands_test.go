// SPDX-License-Identifier: Apache-2.0

package main

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"
)

func runWith(args []string, env map[string]string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	code := run(context.Background(), args, func(k string) string { return env[k] }, &stdout, &stderr, deps{now: time.Now})
	return code, stdout.String(), stderr.String()
}

func TestExchangeAWSNamesEveryProblemAndSendsNothing(t *testing.T) {
	code, out, errText := runWith([]string{"exchange-aws"}, nil)
	if code != exitUsage || out != "" {
		t.Fatalf("code %d stdout %q", code, out)
	}
	for _, want := range []string{"ingest", "product id", "secret name", "region", "install token"} {
		if !strings.Contains(errText, want) {
			t.Errorf("stderr lacks %q: %s", want, errText)
		}
	}
}

func TestExchangeAWSWithoutCredentialsFailsBeforeAnythingIsSent(t *testing.T) {
	env := map[string]string{
		"IMPACT_INGEST_ENDPOINT": "https://ingest.example.com", "IMPACT_PRODUCT_ID": "p1", "IMPACT_KEY_SECRET": "impact-ai/ingest",
		"AWS_REGION": "eu-west-1", "IMPACT_INSTALL_TOKEN": "impactinstall_dev_abcdefghijklmnopqrstuvwxyz0123456789ABCD",
		"AWS_SHARED_CREDENTIALS_FILE": "/nonexistent", "IMPACT_EXCHANGE_TIMEOUT": "5s",
	}
	code, _, errText := runWith([]string{"exchange-aws"}, env)
	if code != exitRefused || !strings.Contains(errText, "install command is still valid") {
		t.Fatalf("code %d: %s", code, errText)
	}
	if strings.Contains(errText, "impactinstall_") {
		t.Error("the token must never be printed")
	}
}

func TestFetchKeyNeedsASecretAndARegion(t *testing.T) {
	code, out, _ := runWith([]string{"fetch-key"}, nil)
	if code != exitUsage || out != "" {
		t.Fatalf("code %d stdout %q", code, out)
	}
}
