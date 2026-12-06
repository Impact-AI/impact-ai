// SPDX-License-Identifier: Apache-2.0

package cover

import "testing"

// A mutating webhook sees a pod before the API server validates its name: a line break in it stays out of the log's
// lines, whatever handler writes them.
func TestALogNamesARequestOnOneLine(t *testing.T) {
	got := name("shop\nlevel=INFO", Workload{Kind: "Deployment", Name: "api\r\nlevel=ERROR"})
	if want := "shop level=INFO/Deployment/api  level=ERROR"; got != want {
		t.Fatalf("name() = %q, want %q", got, want)
	}
	if got := oneLine("a\nb\rc\u2028d\u0085e\x1bf\tg"); got != "a b c d e f g" {
		t.Fatalf("oneLine() = %q", got)
	}
}
