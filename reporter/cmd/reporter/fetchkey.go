// SPDX-License-Identifier: Apache-2.0

package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"time"

	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/awscloud"
)

// runFetchKey is `reporter fetch-key`: print the ingest key held in the customer's own secret, with the credentials the
// machine has (an instance profile). It is how the collector service of a virtual machine gets its key without a file.
// It prints the key and nothing else on stdout; every sentence goes to stderr and never contains the key.
func runFetchKey(ctx context.Context, args []string, getenv func(string) string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("reporter fetch-key", flag.ContinueOnError)
	fs.SetOutput(stderr)
	name := fs.String("secret-name", envOr(getenv, "IMPACT_API_KEY_SECRET", ""), "the secret's name or ARN")
	region := fs.String("region", getenv("AWS_REGION"), "its region")
	if err := fs.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return 0
		}
		return exitUsage
	}
	if !awsSecretNamePattern.MatchString(*name) || !awsRegionPattern.MatchString(*region) {
		fmt.Fprintln(stderr, "reporter fetch-key: want --secret-name and --region")
		return exitUsage
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	client := &awscloud.Client{Region: *region, Chain: &awscloud.Chain{Getenv: getenv}}
	value, _, err := client.GetSecret(ctx, *name)
	if err != nil {
		fmt.Fprintf(stderr, "reporter fetch-key: could not read the secret %q: %v\n", *name, err)
		return exitRefused
	}
	var doc struct {
		Key string `json:"ingest-key"`
	}
	if json.Unmarshal([]byte(value), &doc) != nil || doc.Key == "" {
		fmt.Fprintf(stderr, "reporter fetch-key: the secret %q holds no ingest-key\n", *name)
		return exitRefused
	}
	fmt.Fprintln(stdout, doc.Key)
	return 0
}
