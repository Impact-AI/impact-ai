// SPDX-License-Identifier: Apache-2.0

// Command caller is the fixture workload of network capture: a Go program with no tracing of its own that calls a model
// provider (the mock) over HTTP with the standard library's client, every two seconds, and logs the answer's status.
package main

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"os"
	"time"
)

func main() {
	base := os.Getenv("PROVIDER_URL")
	if base == "" {
		fmt.Fprintln(os.Stderr, "PROVIDER_URL is not set")
		os.Exit(2)
	}
	body := []byte(`{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hello from the go caller"}]}`)
	client := &http.Client{Timeout: 10 * time.Second}
	for n := 1; ; n++ {
		req, err := http.NewRequest(http.MethodPost, base+"/v1/chat/completions", bytes.NewReader(body))
		if err != nil {
			fmt.Fprintln(os.Stderr, "request:", err)
			os.Exit(1)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer fixture-not-a-key")
		resp, err := client.Do(req)
		if err != nil {
			fmt.Printf("call %d: error %v\n", n, err)
		} else {
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			fmt.Printf("call %d: status %d\n", n, resp.StatusCode)
		}
		time.Sleep(2 * time.Second)
	}
}
