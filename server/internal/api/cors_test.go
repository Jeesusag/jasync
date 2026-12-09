package api

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestCORSRequiresExplicitOrigin(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	request := func(allowed, origin, method, headers string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodOptions, "/", nil)
		r.Header.Set("Origin", origin)
		r.Header.Set("Access-Control-Request-Method", method)
		r.Header.Set("Access-Control-Request-Headers", headers)
		w := httptest.NewRecorder()
		CORS(next, allowed).ServeHTTP(w, r)
		return w
	}
	if w := request("", "https://example.test", "GET", ""); w.Code != 403 {
		t.Fatal("unconfigured origin accepted")
	}
	if w := request("*", "https://example.test", "GET", ""); w.Code != 403 {
		t.Fatal("wildcard accepted")
	}
	if w := request("app://obsidian.md", "app://obsidian.md", "POST", "authorization, content-type"); w.Code != 204 || w.Header().Get("Access-Control-Allow-Origin") != "app://obsidian.md" {
		t.Fatal("allowed origin rejected")
	}
	if w := request("app://obsidian.md", "app://obsidian.md", "POST", "authorization, content-type, jasync-if-vault-cursor"); w.Code != 204 {
		t.Fatal("conditional write header rejected")
	}
	if w := request("app://obsidian.md", "https://other.test", "GET", ""); w.Code != 403 {
		t.Fatal("unexpected origin accepted")
	}
	if w := request("app://obsidian.md", "app://obsidian.md", "POST", "x-unknown"); w.Code != 403 {
		t.Fatal("unexpected header accepted")
	}
}
