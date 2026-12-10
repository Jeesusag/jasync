package api

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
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
	code, err := db.IssuePairing(ctx, vaults[0], devices[0])
	if err != nil {
		t.Fatal(err)
	}
	defer clear(code)
	newDevice := "fb000000-0000-4000-8000-000000000003"
	newToken := bytes.Repeat([]byte{0xc3}, 32)
	body, err := json.Marshal(map[string]string{"code": base64.RawURLEncoding.EncodeToString(code), "device_id": newDevice, "token": base64.RawURLEncoding.EncodeToString(newToken)})
	if err != nil {
		t.Fatal(err)
	}
	pair := func(vault string) int {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/v1/vaults/"+vault+"/pair/redeem-retryable", bytes.NewReader(body)))
		return w.Code
	}
	if got := pair(vaults[1]); got != http.StatusUnauthorized {
		t.Fatalf("wrong invitation destination: %d", got)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/v1/vaults/"+vaults[1]+"/pair/cancel-retryable", bytes.NewReader(body)))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("wrong destination cancellation: %d", w.Code)
	}
	var count int
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM devices WHERE id=$1`, newDevice).Scan(&count); err != nil || count != 0 {
		t.Fatalf("wrong destination created device: %d, %v", count, err)
	}
	for i := 0; i < 2; i++ {
		if got := pair(vaults[0]); got != http.StatusOK {
			t.Fatalf("correct destination or retry: %d", got)
		}
	}
	if got := pair(vaults[1]); got != http.StatusUnauthorized {
		t.Fatalf("wrong destination replay: %d", got)
	}
	if got, err := db.Authenticate(ctx, vaults[0], newToken); err != nil || got != newDevice {
		t.Fatalf("paired device authentication: %v", err)
	}
	identityRequest := httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vaults[0]+"/device-identity", nil)
	identityRequest.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(newToken))
	identityResponse := httptest.NewRecorder()
	h.ServeHTTP(identityResponse, identityRequest)
	var identity struct {
		VaultID  string `json:"vault_id"`
		DeviceID string `json:"device_id"`
	}
	if identityResponse.Code != http.StatusOK || json.Unmarshal(identityResponse.Body.Bytes(), &identity) != nil || identity.VaultID != vaults[0] || identity.DeviceID != newDevice {
		t.Fatalf("paired identity response: status %d", identityResponse.Code)
	}
	otherCode, err := db.IssuePairing(ctx, vaults[1], devices[1])
	if err != nil {
		t.Fatal(err)
	}
	defer clear(otherCode)
	otherBody, err := json.Marshal(map[string]string{"code": base64.RawURLEncoding.EncodeToString(otherCode), "device_id": "fb000000-0000-4000-8000-000000000004", "token": base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0xd4}, 32))})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, "/v1/vaults/"+vaults[1]+"/pair/cancel-retryable", bytes.NewReader(otherBody))
		r.RemoteAddr = "192.0.2.2:1234"
		h.ServeHTTP(w, r)
		if w.Code != http.StatusNoContent {
			t.Fatalf("scoped cancellation or retry: %d", w.Code)
		}
	}
	w = httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodPost, "/v1/vaults/"+vaults[1]+"/pair/redeem-retryable", bytes.NewReader(otherBody))
	r.RemoteAddr = "192.0.2.2:1234"
	h.ServeHTTP(w, r)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("cancelled invitation redeemed: %d", w.Code)
	}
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
			{"POST", "/ws-ticket"}, {"GET", "/device-capabilities"}, {"GET", "/device-identity"},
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
