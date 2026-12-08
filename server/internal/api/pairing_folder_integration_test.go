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
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/internal/store"
	"jasync/server/migrations"
)

func TestFolderPairingHTTPWithEnabledFence(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err = migrations.Apply(ctx, pool); err != nil {
		t.Fatal(err)
	}
	vault, issuer := "e8000000-0000-4000-8000-000000000012", "e9000000-0000-4000-8000-000000000030"
	owner, credential := make([]byte, 32), make([]byte, 32)
	owner[0], owner[1], credential[0], credential[1] = 102, 0xfa, 103, 0xfa
	s := store.Store{DB: pool}
	if err = s.Bootstrap(ctx, vault, issuer, owner); err != nil {
		t.Fatal(err)
	}
	if err = s.SetFolderCapability(ctx, vault, issuer, true); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, vault); err != nil {
		t.Fatal(err)
	}
	code, err := s.IssuePairing(ctx, vault, issuer)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(code)
	device := "e9000000-0000-4000-8000-000000000031"
	body, err := json.Marshal(map[string]string{"code": base64.RawURLEncoding.EncodeToString(code), "device_id": device, "token": base64.RawURLEncoding.EncodeToString(credential)})
	if err != nil {
		t.Fatal(err)
	}
	h := (API{Backend: s}).Handler()
	send := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body)))
		return w
	}
	for i := 0; i < 2; i++ {
		w := send("/v1/pair/redeem-folder-v4")
		if w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("compatible pairing %d: %d", i, w.Code)
		}
	}
	if w := send("/v1/pair/redeem-retryable"); w.Code != http.StatusUnauthorized {
		t.Fatalf("old protocol replay: %d", w.Code)
	}
	if w := send("/v1/pair/cancel-retryable"); w.Code != http.StatusConflict {
		t.Fatalf("consumed cancellation: %d", w.Code)
	}
	if got, err := s.Authenticate(ctx, vault, credential); err != nil || got != device {
		t.Fatalf("authentication: %v", err)
	}
	if value, err := s.OwnFolderCapability(ctx, vault, device); err != nil || value == nil || !*value {
		t.Fatalf("capability: %v", err)
	}
	modeRequest := httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/folder-mode", nil)
	modeRequest.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(credential))
	modeResponse := httptest.NewRecorder()
	h.ServeHTTP(modeResponse, modeRequest)
	if modeResponse.Code != http.StatusOK || modeResponse.Body.String() != "{\"folder_v4_enabled\":true}\n" {
		t.Fatalf("enabled mode HTTP read: %d", modeResponse.Code)
	}
	capRequest := httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/capabilities", nil)
	capRequest.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(credential))
	capResponse := httptest.NewRecorder()
	h.ServeHTTP(capResponse, capRequest)
	var advertised struct {
		RevisionProtocol int `json:"revision_protocol"`
	}
	if capResponse.Code != http.StatusOK || json.Unmarshal(capResponse.Body.Bytes(), &advertised) != nil || advertised.RevisionProtocol != 0 {
		t.Fatalf("legacy protocol advertised after activation: %d", capResponse.Code)
	}
	changes := httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/changes?after=0", nil)
	changes.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(credential))
	blocked := httptest.NewRecorder()
	h.ServeHTTP(blocked, changes)
	if blocked.Code == http.StatusOK {
		t.Fatal("legacy changes allowed after activation")
	}
}
