// SPDX-License-Identifier: Apache-2.0

package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/awscloud"
	"github.com/impact-ai/impact-autoinstrumentation/reporter/internal/exchange"
)

var (
	awsRegionPattern     = regexp.MustCompile(`^[a-z]{2}(-[a-z]+)+-[0-9]$`)
	awsSecretNamePattern = regexp.MustCompile(`^[A-Za-z0-9/_+=.@-]{1,512}$`)
)

// runExchangeAWS is `reporter exchange-aws`: the install command of the AWS targets (Lambda, ECS, virtual machines). The
// customer runs it with their own AWS credentials; it makes one Secrets Manager secret in their account, makes the ingest key
// on their machine, sends impact.ai only its hash with the single-use install token, and prints the secret's ARN. The exit
// codes are those of `reporter exchange`. The credentials need only secretsmanager:CreateSecret, GetSecretValue, PutSecretValue
// and DeleteSecret on that one secret, and sts:GetCallerIdentity (which needs no permission).
func runExchangeAWS(ctx context.Context, args []string, getenv func(string) string, stdout, stderr io.Writer, d deps) int {
	fs := flag.NewFlagSet("reporter exchange-aws", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fallback := func(name, def string) string {
		if v := getenv(name); v != "" {
			return v
		}
		return def
	}
	endpoint := fs.String("ingest-endpoint", envOr(getenv, "IMPACT_ENDPOINT", ""), "base URL of ingest (env IMPACT_ENDPOINT)")
	product := fs.String("product-id", fallback("IMPACT_PRODUCT_ID", ""), "the impact.ai product the install is for (env IMPACT_PRODUCT_ID)")
	tokenFile := fs.String("install-token-file", fallback("IMPACT_INSTALL_TOKEN_FILE", ""), "file holding the install token (env IMPACT_INSTALL_TOKEN_FILE), or the token itself in IMPACT_INSTALL_TOKEN")
	secretName := fs.String("secret-name", envOr(getenv, "IMPACT_API_KEY_SECRET", ""), "name of the secret to make (env IMPACT_API_KEY_SECRET)")
	region := fs.String("region", fallback("AWS_REGION", fallback("AWS_DEFAULT_REGION", "")), "the region of the secret and of the install (env AWS_REGION)")
	timeout := fs.String("timeout", fallback("IMPACT_EXCHANGE_TIMEOUT", defaultExchangeTimeout.String()), "how long the whole run may take")
	allowInsecure := fs.Bool("allow-insecure-ingest", false, "accept a plain http ingest endpoint that is not on this machine (tests and development only)")
	if err := fs.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return 0
		}
		return exitUsage
	}
	var problems []string
	if err := checkIngestEndpoint(strings.TrimSpace(*endpoint), *allowInsecure); err != nil {
		problems = append(problems, err.Error())
	}
	if strings.TrimSpace(*product) == "" {
		problems = append(problems, "product id: --product-id is required")
	}
	if !awsSecretNamePattern.MatchString(*secretName) {
		problems = append(problems, fmt.Sprintf("secret name: want a Secrets Manager name, got %q (set --secret-name)", *secretName))
	}
	if !awsRegionPattern.MatchString(*region) {
		problems = append(problems, fmt.Sprintf("region: want a region such as eu-west-1, got %q (set --region)", *region))
	}
	budget, err := time.ParseDuration(*timeout)
	if err != nil || budget <= 0 {
		problems = append(problems, fmt.Sprintf("timeout: %q is not a positive duration such as 2m", *timeout))
	}
	token := strings.TrimSpace(getenv("IMPACT_INSTALL_TOKEN"))
	if token == "" && *tokenFile != "" {
		raw, err := os.ReadFile(*tokenFile)
		if err != nil {
			fmt.Fprintf(stderr, "reporter exchange-aws: cannot read the install token: %v\n", err)
			return exitUsage
		}
		token = strings.TrimSpace(string(raw))
	}
	if token == "" {
		problems = append(problems, "install token: set IMPACT_INSTALL_TOKEN or --install-token-file")
	}
	if len(problems) > 0 {
		fmt.Fprintln(stderr, "reporter exchange-aws:", strings.Join(problems, "; "))
		return exitUsage
	}

	client := &awscloud.Client{Region: *region, Chain: &awscloud.Chain{Getenv: getenv}}
	callCtx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	account, err := client.AccountID(callCtx)
	if err != nil {
		fmt.Fprintf(stderr, "The command could not read which AWS account its credentials belong to (%v). Nothing was sent to impact.ai, so the install command is still valid; fix the credentials and run it again.\n", err)
		return exitRefused
	}
	store := &exchange.AWSStore{Client: client, Name: *secretName}
	if err := store.Ensure(callCtx); err != nil {
		fmt.Fprintf(stderr, "The command could not make the secret %q in account %s (%v). Nothing was sent to impact.ai, so the install command is still valid; fix the permission it names and run it again.\n", *secretName, account, err)
		return exitRefused
	}
	res := exchange.Run(ctx, exchange.Options{
		Endpoint:     strings.TrimSpace(*endpoint),
		ProductID:    strings.TrimSpace(*product),
		Token:        token,
		ChartVersion: version,
		Target:       &exchange.Target{Kind: "aws", AccountID: account, Region: *region},
		SecretName:   *secretName,
		Secrets:      store,
		Budget:       budget,
		Out:          stderr,
		Log:          slog.New(slog.NewJSONHandler(stderr, nil)),
		Now:          d.now,
		Sleep:        d.sleep,
		Jitter:       d.jitter,
	})
	switch res.Outcome {
	case exchange.Exchanged, exchange.Skipped:
		// What a task definition's `secrets` names for the key: the secret's full ARN, the field, no version.
		fmt.Fprintf(stdout, "secret-arn %s\nvalue-from %s:ingest-key::\naccount %s\nregion %s\n", store.ARN, store.ARN, account, *region)
		return 0
	case exchange.Unavailable:
		return exitUnavailable
	}
	return exitRefused
}
