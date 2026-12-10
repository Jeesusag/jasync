package api

import (
	"errors"
	"net/http"
	"net/url"
	"strings"
)

// ParseAllowedOrigins accepts a comma-separated list of exact origins.
// Empty configuration denies browser-origin requests.
func ParseAllowedOrigins(config string) ([]string, error) {
	if config == "" {
		return nil, nil
	}
	var result []string
	seen := make(map[string]bool)
	for _, part := range strings.Split(config, ",") {
		origin := strings.TrimSpace(part)
		u, err := url.Parse(origin)
		if err != nil || u == nil || (u.Scheme != "https" && u.Scheme != "http" && u.Scheme != "app" && u.Scheme != "capacitor") || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.String() != origin || strings.ContainsAny(origin, "*?\\ \t\r\n") {
			return nil, errors.New("invalid allowed origin")
		}
		if seen[origin] {
			return nil, errors.New("duplicate allowed origin")
		}
		seen[origin] = true
		result = append(result, origin)
	}
	return result, nil
}

func matchesOrigin(origins []string, origin string) bool {
	for _, allowed := range origins {
		if origin == allowed {
			return true
		}
	}
	return false
}

// CORS allows explicitly configured origins. Invalid or empty configuration denies
// browser-origin requests; non-browser clients without Origin remain allowed.
func CORS(next http.Handler, config string) http.Handler {
	origins, _ := ParseAllowedOrigins(config)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin == "" {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Add("Vary", "Origin")
		if !matchesOrigin(origins, origin) {
			http.Error(w, "origin not allowed", http.StatusForbidden)
			return
		}
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Access-Control-Expose-Headers", "Retry-After")
		if r.Method == http.MethodOptions {
			method := r.Header.Get("Access-Control-Request-Method")
			if method != "GET" && method != "POST" && method != "PUT" {
				http.Error(w, "method not allowed", http.StatusForbidden)
				return
			}
			for _, header := range strings.Split(r.Header.Get("Access-Control-Request-Headers"), ",") {
				header = strings.ToLower(strings.TrimSpace(header))
				if header != "" && header != "authorization" && header != "content-type" && header != "jasync-if-vault-cursor" {
					http.Error(w, "header not allowed", http.StatusForbidden)
					return
				}
			}
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Jasync-If-Vault-Cursor")
			w.Header().Add("Vary", "Access-Control-Request-Method")
			w.Header().Add("Vary", "Access-Control-Request-Headers")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
