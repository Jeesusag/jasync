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
	h := (API{Backend: s}).Handler()
	before := httptest.NewRequest(http.MethodGet, "/v2/vaults/"+vault+"/changes?after=0", nil)
	before.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(owner))
	beforeResponse := httptest.NewRecorder()
	h.ServeHTTP(beforeResponse, before)
	if beforeResponse.Code == http.StatusOK {
		t.Fatal("v2 access allowed before activation")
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
		RevisionProtocol        int `json:"revision_protocol"`
		FolderRevisionREST      int `json:"folder_revision_rest"`
		VaultCursorPrecondition int `json:"vault_cursor_precondition"`
	}
	if capResponse.Code != http.StatusOK || json.Unmarshal(capResponse.Body.Bytes(), &advertised) != nil || advertised.RevisionProtocol != 0 || advertised.FolderRevisionREST != 1 || advertised.VaultCursorPrecondition != 1 {
		t.Fatalf("legacy protocol advertised after activation: %d", capResponse.Code)
	}
	changes := httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/changes?after=0", nil)
	changes.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(credential))
	blocked := httptest.NewRecorder()
	h.ServeHTTP(blocked, changes)
	if blocked.Code == http.StatusOK {
		t.Fatal("legacy changes allowed after activation")
	}
	file, op, cancelID := "e9000000-0000-4000-8000-000000000043", "e9000000-0000-4000-8000-000000000044", "e9000000-0000-4000-8000-000000000045"
	operation, err := json.Marshal(map[string]any{"operation_id": op, "file_id": file, "base_revision": "0", "kind": "put", "protocol_version": 2, "payload_format": 4, "nonce": make([]byte, 12), "ciphertext": make([]byte, 16)})
	if err != nil {
		t.Fatal(err)
	}
	call := func(method, path string, payload []byte) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, bytes.NewReader(payload))
		r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(credential))
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	base := "/v2/vaults/" + vault
	conditional := func(payload []byte, values ...string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, base+"/operations", bytes.NewReader(payload))
		r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(credential))
		for _, value := range values {
			r.Header.Add("Jasync-If-Vault-Cursor", value)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	if w := conditional(operation, "0"); w.Code != http.StatusOK {
		t.Fatalf("conditional v2 write: %d", w.Code)
	}
	if w := conditional(operation, "0"); w.Code != http.StatusOK {
		t.Fatalf("conditional committed retry: %d", w.Code)
	}
	stale, err := json.Marshal(map[string]any{"operation_id": "e9000000-0000-4000-8000-000000000046", "file_id": "e9000000-0000-4000-8000-000000000047", "base_revision": "0", "kind": "put", "protocol_version": 2, "payload_format": 4, "nonce": make([]byte, 12), "ciphertext": make([]byte, 16)})
	if err != nil {
		t.Fatal(err)
	}
	if w := conditional(stale, "0"); w.Code != http.StatusConflict {
		t.Fatalf("stale vault cut accepted: %d", w.Code)
	}
	if w := conditional(stale); w.Code != http.StatusBadRequest {
		t.Fatalf("unconditional v2 creation accepted: %d", w.Code)
	}
	if w := conditional(stale, "01"); w.Code != http.StatusBadRequest {
		t.Fatalf("noncanonical cut accepted: %d", w.Code)
	}
	if w := conditional(stale, "1", "1"); w.Code != http.StatusBadRequest {
		t.Fatalf("duplicate precondition accepted: %d", w.Code)
	}
	for i := 0; i < 2; i++ {
		w := call(http.MethodPost, base+"/operations", operation)
		if w.Code != http.StatusOK {
			t.Fatalf("v2 operation %d: %d", i, w.Code)
		}
	}
	w := call(http.MethodGet, base+"/revisions/1", nil)
	var stored store.Revision
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &stored) != nil || stored.ProtocolVersion != 2 || stored.PayloadFormat == nil || *stored.PayloadFormat != 4 {
		t.Fatalf("v2 metadata missing: %d", w.Code)
	}
	changed, err := json.Marshal(map[string]any{"operation_id": op, "file_id": file, "base_revision": "0", "kind": "put", "protocol_version": 2, "payload_format": 3, "nonce": make([]byte, 12), "ciphertext": make([]byte, 16)})
	if err != nil {
		t.Fatal(err)
	}
	if w = call(http.MethodPost, base+"/operations", changed); w.Code != http.StatusConflict {
		t.Fatalf("changed v2 format accepted: %d", w.Code)
	}
	missing, err := json.Marshal(map[string]any{"operation_id": op, "file_id": file, "base_revision": "0", "kind": "put", "protocol_version": 2, "nonce": make([]byte, 12), "ciphertext": make([]byte, 16)})
	if err != nil {
		t.Fatal(err)
	}
	if w = call(http.MethodPost, base+"/operations", missing); w.Code != http.StatusBadRequest {
		t.Fatalf("missing format accepted: %d", w.Code)
	}
	if w = call(http.MethodPost, "/v1/vaults/"+vault+"/operations", operation); w.Code != http.StatusBadRequest {
		t.Fatalf("v1 route accepted v2 body: %d", w.Code)
	}
	for _, path := range []string{"/changes?after=0", "/snapshot", "/revisions/1", "/revisions/1/digest", "/files/" + file + "/revisions"} {
		if w := call(http.MethodGet, base+path, nil); w.Code != http.StatusOK {
			t.Fatalf("v2 read %s: %d", path, w.Code)
		}
	}
	if w := call(http.MethodGet, base+"/cursor", nil); w.Code != http.StatusOK || w.Body.String() != "{\"cursor\":\"1\"}\n" || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("v2 cursor read: %d %s", w.Code, w.Body.String())
	}
	for _, method := range []string{http.MethodPost, http.MethodGet} {
		if w := call(method, base+"/operations/"+cancelID+"/cancel", nil); w.Code != http.StatusNoContent {
			t.Fatalf("v2 cancellation %s: %d", method, w.Code)
		}
	}
	if w := call(http.MethodPost, "/v1/vaults/"+vault+"/operations", operation); w.Code == http.StatusOK {
		t.Fatal("legacy write accepted after activation")
	}
	if err = s.Revoke(ctx, vault, device); err != nil {
		t.Fatal(err)
	}
	if w := call(http.MethodGet, base+"/changes?after=0", nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("revoked v2 read: %d", w.Code)
	}
}

func TestFolderRevisionRoutesNeverFallBackToLegacyBackend(t *testing.T) {
	b := &fakeBackend{}
	h := (API{Backend: b}).Handler()
	token := make([]byte, 32)
	token[0] = 42
	body, err := json.Marshal(map[string]any{"operation_id": "30000000-0000-4000-8000-000000000001", "file_id": "40000000-0000-4000-8000-000000000001", "base_revision": "0", "kind": "put", "protocol_version": 1, "nonce": make([]byte, 12), "ciphertext": make([]byte, 16)})
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(http.MethodPost, "/v2/vaults/"+vault+"/operations", bytes.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusServiceUnavailable || b.op.ID != "" {
		t.Fatalf("v2 request fell back: %d", w.Code)
	}
}
