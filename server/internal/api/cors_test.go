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

func TestCORSExposesRetryAfterOnlyToAllowedOrigins(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "60")
		w.WriteHeader(http.StatusTooManyRequests)
	})
	for _, test := range []struct {
		origin  string
		status  int
		exposed string
	}{
		{"app://obsidian.md", http.StatusTooManyRequests, "Retry-After"},
		{"https://untrusted.example", http.StatusForbidden, ""},
	} {
		r := httptest.NewRequest(http.MethodPost, "/", nil)
		r.Header.Set("Origin", test.origin)
		w := httptest.NewRecorder()
		CORS(next, "app://obsidian.md").ServeHTTP(w, r)
		if w.Code != test.status || w.Header().Get("Access-Control-Expose-Headers") != test.exposed {
			t.Fatalf("origin response: %d, %q", w.Code, w.Header().Get("Access-Control-Expose-Headers"))
		}
	}
}

func TestMultipleExactOriginsAndInvalidConfiguration(t *testing.T) {
	const config = "app://obsidian.md, http://localhost,capacitor://localhost,https://[::1]:4321"
	origins, err := ParseAllowedOrigins(config)
	if err != nil || len(origins) != 4 {
		t.Fatalf("origins: %v %v", origins, err)
	}
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	for _, origin := range []string{"app://obsidian.md", "http://localhost", "capacitor://localhost", "https://[::1]:4321"} {
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		r.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		CORS(next, config).ServeHTTP(w, r)
		if w.Code != 204 || w.Header().Get("Access-Control-Allow-Origin") != origin {
			t.Fatalf("origin %s: %d", origin, w.Code)
		}
	}
	for _, invalid := range []string{"*", "https://allowed.example,*", "https://*.example", "https://example.test/path", "https://example.test/", "null", "http://user@example.test", "http://localhost,", "http://localhost,http://localhost"} {
		if _, err := ParseAllowedOrigins(invalid); err == nil {
			t.Fatalf("accepted %q", invalid)
		}
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		r.Header.Set("Origin", "http://localhost")
		w := httptest.NewRecorder()
		CORS(next, invalid).ServeHTTP(w, r)
		if w.Code != 403 {
			t.Fatalf("invalid config %q was not rejected", invalid)
		}
	}
	for _, origin := range []string{"https://localhost", "http://localhost.evil.test", "null"} {
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		r.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		CORS(next, config).ServeHTTP(w, r)
		if w.Code != 403 {
			t.Fatalf("accepted origin %q", origin)
		}
	}
}
