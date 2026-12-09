package main

import (
	"context"
	"errors"
	"jasync/server/internal/store"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestQuotaConfiguration(t *testing.T) {
	for _, tc := range []struct {
		input string
		want  int64
		valid bool
	}{
		{"", store.DefaultQuotaBytes, true}, {"16", 16, true}, {"0", 0, false}, {"-1", 0, false}, {"01", 0, false}, {"9223372036854775808", 0, false},
	} {
		got, err := quotaBytes(tc.input)
		if (err == nil) != tc.valid || (tc.valid && got != tc.want) {
			t.Fatalf("quota %q: got %d, err %v", tc.input, got, err)
		}
	}
}

func TestInvalidOriginsStopStartupBeforeDatabaseAccess(t *testing.T) {
	t.Setenv("JASYNC_ALLOWED_ORIGIN", "app://obsidian.md,*")
	t.Setenv("JASYNC_DATABASE_URL", "")
	t.Setenv("JASYNC_DATABASE_URL_FILE", "")
	if err := run(); err == nil || err.Error() != "invalid allowed origin" {
		t.Fatalf("invalid origins did not stop startup: %v", err)
	}
}

func TestReadinessRequiresSchemaVerification(t *testing.T) {
	for _, tc := range []struct {
		err    error
		status int
	}{{nil, http.StatusNoContent}, {errors.New("internal detail"), http.StatusServiceUnavailable}} {
		called := false
		h := readiness(func(ctx context.Context) error {
			called = true
			if _, ok := ctx.Deadline(); !ok {
				t.Error("missing deadline")
			}
			return tc.err
		})
		w := httptest.NewRecorder()
		h(w, httptest.NewRequest(http.MethodGet, "/readyz", nil))
		if !called || w.Code != tc.status || (tc.err != nil && w.Body.String() != "unavailable\n") {
			t.Fatalf("readiness response: %d %q", w.Code, w.Body.String())
		}
	}
}
