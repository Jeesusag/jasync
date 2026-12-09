package api

import (
	"bytes"
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/jackc/pgx/v5"
	"jasync/server/internal/store"
	"jasync/server/migrations"
)

// These synthetic identities exercise authorization, not a complete person
// onboarding or end-to-end encryption workflow.
func TestTwoVaultCredentialIsolationPostgres(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if err = migrations.Apply(ctx, conn); err != nil {
		t.Fatal(err)
	}
	db := store.Store{DB: conn}
	vaults := []string{"fa000000-0000-4000-8000-000000000001", "fa000000-0000-4000-8000-000000000002"}
	devices := []string{"fb000000-0000-4000-8000-000000000001", "fb000000-0000-4000-8000-000000000002"}
	tokens := [][]byte{bytes.Repeat([]byte{0xa1}, 32), bytes.Repeat([]byte{0xb2}, 32)}
	for i := range vaults {
		if err = db.Bootstrap(ctx, vaults[i], devices[i], tokens[i]); err != nil {
			t.Fatal(err)
		}
	}
	h := (API{Backend: db}).Handler()
	request := func(method, path string, token []byte) int {
		r := httptest.NewRequest(method, path, nil)
		r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	for i, vault := range vaults {
		base := "/v1/vaults/" + vault
		if got := request(http.MethodGet, base+"/cursor", tokens[i]); got != http.StatusOK {
			t.Fatalf("own cursor: %d", got)
		}
		for _, route := range []struct{ method, path string }{
			{"GET", "/cursor"}, {"GET", "/changes"}, {"GET", "/snapshot"},
			{"GET", "/recovery"}, {"PUT", "/recovery"}, {"POST", "/operations"},
			{"GET", "/revisions/1"}, {"GET", "/revisions/1/digest"},
			{"GET", "/files/fc000000-0000-4000-8000-000000000001/revisions"},
			{"POST", "/ws-ticket"}, {"GET", "/device-capabilities"},
		} {
			if got := request(route.method, base+route.path, tokens[1-i]); got != http.StatusUnauthorized {
				t.Errorf("cross-vault %s %s: %d", route.method, route.path, got)
			}
		}
	}
	if err = db.Revoke(ctx, vaults[0], devices[0]); err != nil {
		t.Fatal(err)
	}
	if got := request("GET", "/v1/vaults/"+vaults[0]+"/cursor", tokens[0]); got != http.StatusUnauthorized {
		t.Fatalf("revoked: %d", got)
	}
	if got := request("GET", "/v1/vaults/"+vaults[1]+"/cursor", tokens[1]); got != http.StatusOK {
		t.Fatalf("other vault after revocation: %d", got)
	}
}
