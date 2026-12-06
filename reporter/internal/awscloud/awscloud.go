// SPDX-License-Identifier: Apache-2.0

// Package awscloud is the little of AWS the kit needs on machines and in the command a customer runs with their own
// credentials: Signature Version 4 on the standard library, the credentials a process has (environment, container
// credentials, a shared credentials file, an instance profile), Secrets Manager's four calls on one secret and the
// caller's account. It has no dependency, and it names no action that changes anything but the one secret it is given.
package awscloud

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Credentials are the keys a request is signed with.
type Credentials struct {
	AccessKeyID, SecretAccessKey, SessionToken string
	Expires                                    time.Time // zero: they do not expire
}

func hmacSHA256(key []byte, data string) []byte {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(data))
	return m.Sum(nil)
}

func hexSHA256(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// Sign adds the Signature Version 4 headers of service in region to req, whose body is body. The headers it signs are
// host, x-amz-date, x-amz-security-token (when there is a session) and every header of req that starts with x-amz- or
// is content-type.
func Sign(req *http.Request, body []byte, c Credentials, region, service string, now time.Time) {
	now = now.UTC()
	date, stamp := now.Format("20060102"), now.Format("20060102T150405Z")
	req.Header.Set("X-Amz-Date", stamp)
	if c.SessionToken != "" {
		req.Header.Set("X-Amz-Security-Token", c.SessionToken)
	}
	headers := map[string]string{"host": req.URL.Host}
	for name, values := range req.Header {
		lower := strings.ToLower(name)
		if strings.HasPrefix(lower, "x-amz-") || lower == "content-type" {
			headers[lower] = strings.Join(strings.Fields(strings.Join(values, ",")), " ")
		}
	}
	names := make([]string, 0, len(headers))
	for name := range headers {
		names = append(names, name)
	}
	sort.Strings(names)
	var canonicalHeaders strings.Builder
	for _, name := range names {
		canonicalHeaders.WriteString(name + ":" + headers[name] + "\n")
	}
	signed := strings.Join(names, ";")
	path := req.URL.EscapedPath()
	if path == "" {
		path = "/"
	}
	query := req.URL.Query()
	pairs := make([]string, 0, len(query))
	for key, values := range query {
		for _, value := range values {
			pairs = append(pairs, url.QueryEscape(key)+"="+url.QueryEscape(value))
		}
	}
	sort.Strings(pairs)
	canonical := strings.Join([]string{req.Method, path, strings.Join(pairs, "&"), canonicalHeaders.String(), signed, hexSHA256(body)}, "\n")
	scope := strings.Join([]string{date, region, service, "aws4_request"}, "/")
	toSign := strings.Join([]string{"AWS4-HMAC-SHA256", stamp, scope, hexSHA256([]byte(canonical))}, "\n")
	key := hmacSHA256(hmacSHA256(hmacSHA256(hmacSHA256([]byte("AWS4"+c.SecretAccessKey), date), region), service), "aws4_request")
	signature := hex.EncodeToString(hmacSHA256(key, toSign))
	req.Header.Set("Authorization", fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s", c.AccessKeyID, scope, signed, signature))
}

// ErrNoCredentials says that no source had any.
var ErrNoCredentials = errors.New("no AWS credentials: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (for a profile that signs in with single sign-on: `aws configure export-credentials --format env`), or run on a machine with an instance profile")

// Chain finds credentials: the environment, the task or container credentials endpoint, a shared credentials file
// (static keys of a profile) and the instance profile (IMDSv2), in that order.
type Chain struct {
	Getenv func(string) string
	Client *http.Client
	// IMDS is the instance metadata address; empty means 169.254.169.254.
	IMDS string
	Now  func() time.Time
}

func (c *Chain) env(name string) string {
	if c.Getenv != nil {
		return c.Getenv(name)
	}
	return os.Getenv(name)
}

func (c *Chain) client() *http.Client {
	if c.Client != nil {
		return c.Client
	}
	return &http.Client{Timeout: 3 * time.Second}
}

// Credentials returns the first credentials found.
func (c *Chain) Credentials(ctx context.Context) (Credentials, error) {
	if id, secret := c.env("AWS_ACCESS_KEY_ID"), c.env("AWS_SECRET_ACCESS_KEY"); id != "" && secret != "" {
		return Credentials{AccessKeyID: id, SecretAccessKey: secret, SessionToken: c.env("AWS_SESSION_TOKEN")}, nil
	}
	if found, ok := c.container(ctx); ok {
		return found, nil
	}
	if found, ok := c.file(); ok {
		return found, nil
	}
	if found, ok := c.instance(ctx); ok {
		return found, nil
	}
	return Credentials{}, ErrNoCredentials
}

type credentialDocument struct {
	AccessKeyID     string
	SecretAccessKey string
	Token           string
	SessionToken    string
	Expiration      time.Time
}

func (d credentialDocument) credentials() (Credentials, bool) {
	token := d.Token
	if token == "" {
		token = d.SessionToken
	}
	return Credentials{AccessKeyID: d.AccessKeyID, SecretAccessKey: d.SecretAccessKey, SessionToken: token, Expires: d.Expiration}, d.AccessKeyID != "" && d.SecretAccessKey != ""
}

func (c *Chain) fetch(ctx context.Context, method, target string, header map[string]string) ([]byte, bool) {
	req, err := http.NewRequestWithContext(ctx, method, target, nil)
	if err != nil {
		return nil, false
	}
	for k, v := range header {
		req.Header.Set(k, v)
	}
	res, err := c.client().Do(req)
	if err != nil {
		return nil, false
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 1<<16))
	return body, err == nil && res.StatusCode == http.StatusOK
}

func (c *Chain) container(ctx context.Context) (Credentials, bool) {
	target := c.env("AWS_CONTAINER_CREDENTIALS_FULL_URI")
	if target == "" {
		if relative := c.env("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI"); relative != "" {
			target = "http://169.254.170.2" + relative
		}
	}
	if target == "" {
		return Credentials{}, false
	}
	header := map[string]string{}
	if token := c.env("AWS_CONTAINER_AUTHORIZATION_TOKEN"); token != "" {
		header["Authorization"] = token
	} else if file := c.env("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE"); file != "" {
		if raw, err := os.ReadFile(file); err == nil {
			header["Authorization"] = strings.TrimSpace(string(raw))
		}
	}
	body, ok := c.fetch(ctx, http.MethodGet, target, header)
	var d credentialDocument
	if !ok || json.Unmarshal(body, &d) != nil {
		return Credentials{}, false
	}
	return d.credentials()
}

func (c *Chain) file() (Credentials, bool) {
	path := c.env("AWS_SHARED_CREDENTIALS_FILE")
	if path == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return Credentials{}, false
		}
		path = filepath.Join(home, ".aws", "credentials")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return Credentials{}, false
	}
	profile := c.env("AWS_PROFILE")
	if profile == "" {
		profile = "default"
	}
	var found Credentials
	in := false
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		switch {
		case strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]"):
			in = strings.TrimSpace(line[1:len(line)-1]) == profile
		case in:
			key, value, ok := strings.Cut(line, "=")
			if !ok {
				continue
			}
			switch strings.TrimSpace(key) {
			case "aws_access_key_id":
				found.AccessKeyID = strings.TrimSpace(value)
			case "aws_secret_access_key":
				found.SecretAccessKey = strings.TrimSpace(value)
			case "aws_session_token":
				found.SessionToken = strings.TrimSpace(value)
			}
		}
	}
	return found, found.AccessKeyID != "" && found.SecretAccessKey != ""
}

func (c *Chain) instance(ctx context.Context) (Credentials, bool) {
	base := c.IMDS
	if base == "" {
		base = "http://169.254.169.254"
	}
	token, ok := c.fetch(ctx, http.MethodPut, base+"/latest/api/token", map[string]string{"X-aws-ec2-metadata-token-ttl-seconds": "300"})
	if !ok {
		return Credentials{}, false
	}
	header := map[string]string{"X-aws-ec2-metadata-token": string(token)}
	role, ok := c.fetch(ctx, http.MethodGet, base+"/latest/meta-data/iam/security-credentials/", header)
	name := strings.TrimSpace(strings.SplitN(string(role), "\n", 2)[0])
	if !ok || name == "" {
		return Credentials{}, false
	}
	body, ok := c.fetch(ctx, http.MethodGet, base+"/latest/meta-data/iam/security-credentials/"+url.PathEscape(name), header)
	var d credentialDocument
	if !ok || json.Unmarshal(body, &d) != nil {
		return Credentials{}, false
	}
	return d.credentials()
}

// Client calls AWS in one region with credentials from a chain.
type Client struct {
	Region string
	Chain  *Chain
	HTTP   *http.Client
	// Endpoint overrides https://<service>.<region>.amazonaws.com (tests).
	Endpoint func(service string) string
	Now      func() time.Time
}

// APIError is an error answer of AWS: its code (ResourceNotFoundException) and its message.
type APIError struct {
	Status  int
	Code    string
	Message string
}

func (e *APIError) Error() string {
	return fmt.Sprintf("AWS answered %d %s: %s", e.Status, e.Code, e.Message)
}

func (c *Client) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

func (c *Client) endpoint(service string) string {
	if c.Endpoint != nil {
		return c.Endpoint(service)
	}
	return fmt.Sprintf("https://%s.%s.amazonaws.com/", service, c.Region)
}

func (c *Client) do(ctx context.Context, service string, body []byte, header map[string]string) ([]byte, error) {
	credentials, err := c.Chain.Credentials(ctx)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint(service), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	for k, v := range header {
		req.Header.Set(k, v)
	}
	Sign(req, body, credentials, c.Region, service, c.now())
	client := c.HTTP
	if client == nil {
		client = &http.Client{Timeout: 20 * time.Second}
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	answer, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if res.StatusCode/100 != 2 {
		var e struct {
			Type    string `json:"__type"`
			Code    string `json:"Code"`
			Message string `json:"Message"`
			M       string `json:"message"`
		}
		_ = json.Unmarshal(answer, &e)
		code := e.Type
		if code == "" {
			code = e.Code
		}
		if code == "" {
			code = strings.TrimSpace(strings.SplitN(res.Header.Get("X-Amzn-Errortype"), ":", 2)[0])
		}
		if i := strings.LastIndex(code, "#"); i >= 0 {
			code = code[i+1:]
		}
		message := e.Message
		if message == "" {
			message = e.M
		}
		return nil, &APIError{Status: res.StatusCode, Code: code, Message: message}
	}
	return answer, nil
}

// Secret is one secret of Secrets Manager, by name or ARN.
type Secret struct {
	Name string
	ARN  string // set by Ensure and Get
}

func (c *Client) secrets(ctx context.Context, action string, request map[string]any) ([]byte, error) {
	body, _ := json.Marshal(request)
	return c.do(ctx, "secretsmanager", body, map[string]string{
		"Content-Type": "application/x-amz-json-1.1",
		"X-Amz-Target": "secretsmanager." + action,
	})
}

// IsNotFound says whether err is the answer for a secret that is not there.
func IsNotFound(err error) bool {
	var e *APIError
	return errors.As(err, &e) && e.Code == "ResourceNotFoundException"
}

// GetSecret returns the secret's current string and its ARN.
func (c *Client) GetSecret(ctx context.Context, name string) (value, arn string, err error) {
	answer, err := c.secrets(ctx, "GetSecretValue", map[string]any{"SecretId": name})
	if err != nil {
		return "", "", err
	}
	var out struct{ SecretString, ARN string }
	if err := json.Unmarshal(answer, &out); err != nil {
		return "", "", err
	}
	return out.SecretString, out.ARN, nil
}

// CreateSecret makes the secret with value and returns its ARN.
func (c *Client) CreateSecret(ctx context.Context, name, value string) (string, error) {
	answer, err := c.secrets(ctx, "CreateSecret", map[string]any{
		"Name": name, "SecretString": value, "Description": "The ingest key of an impact.ai install, made by its install command.",
	})
	if err != nil {
		return "", err
	}
	var out struct{ ARN string }
	return out.ARN, json.Unmarshal(answer, &out)
}

// PutSecret sets the secret's value.
func (c *Client) PutSecret(ctx context.Context, name, value string) error {
	_, err := c.secrets(ctx, "PutSecretValue", map[string]any{"SecretId": name, "SecretString": value})
	return err
}

// DeleteSecret removes the secret at once, with no recovery window: it holds only a key of this install.
func (c *Client) DeleteSecret(ctx context.Context, name string) error {
	_, err := c.secrets(ctx, "DeleteSecret", map[string]any{"SecretId": name, "ForceDeleteWithoutRecovery": true})
	return err
}

// AccountID is the account the credentials belong to (STS GetCallerIdentity).
func (c *Client) AccountID(ctx context.Context) (string, error) {
	answer, err := c.do(ctx, "sts", []byte("Action=GetCallerIdentity&Version=2011-06-15"), map[string]string{
		"Content-Type": "application/x-www-form-urlencoded; charset=utf-8", "Accept": "application/json",
	})
	if err != nil {
		return "", err
	}
	var out struct {
		GetCallerIdentityResponse struct {
			GetCallerIdentityResult struct{ Account string }
		}
	}
	if err := json.Unmarshal(answer, &out); err != nil {
		return "", err
	}
	return out.GetCallerIdentityResponse.GetCallerIdentityResult.Account, nil
}
