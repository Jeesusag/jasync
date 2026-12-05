package api

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/jackc/pgx/v5"
	"golang.org/x/crypto/argon2"
	"jasync/server/internal/store"
)

func TestHTTPWithPostgresSyntheticClients(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set JASYNC_TEST_DATABASE_URL to an isolated, disposable PostgreSQL database")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	schema, err := os.ReadFile("../../migrations/001_initial.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, string(schema)); err != nil {
		t.Fatal(err)
	}
	v := "11000000-0000-4000-8000-000000000001"
	d1 := "22000000-0000-4000-8000-000000000001"
	d2 := "22000000-0000-4000-8000-000000000002"
	f := "33000000-0000-4000-8000-000000000001"
	op := "44000000-0000-4000-8000-000000000001"
	if _, err = conn.Exec(ctx, `INSERT INTO vaults(id) VALUES($1)`, v); err != nil {
		t.Fatal(err)
	}
	tokens := [][]byte{make([]byte, 32), make([]byte, 32)}
	for i, id := range []string{d1, d2} {
		if _, err = rand.Read(tokens[i]); err != nil {
			t.Fatal(err)
		}
		hash := sha256.Sum256(tokens[i])
		if _, err = conn.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES($1,$2,$3)`, id, v, hash[:]); err != nil {
			t.Fatal(err)
		}
	}
	code, err := (store.Store{DB: conn}).IssuePairing(ctx, v, d1)
	if err != nil {
		t.Fatal(err)
	}
	codeBody, err := json.Marshal(map[string]string{"code": base64.RawURLEncoding.EncodeToString(code)})
	if err != nil {
		t.Fatal(err)
	}
	pairHandler := (API{Backend: store.Store{DB: conn}}).Handler()
	pair := func() *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/v1/pair/redeem", bytes.NewReader(codeBody))
		w := httptest.NewRecorder()
		pairHandler.ServeHTTP(w, r)
		return w
	}
	paired := pair()
	if paired.Code != http.StatusOK || paired.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("pair: %d", paired.Code)
	}
	var credentials struct {
		VaultID  string `json:"vault_id"`
		DeviceID string `json:"device_id"`
		Token    string `json:"token"`
	}
	if err = json.Unmarshal(paired.Body.Bytes(), &credentials); err != nil {
		t.Fatal(err)
	}
	secret, err := base64.RawURLEncoding.DecodeString(credentials.Token)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := (store.Store{DB: conn}).Authenticate(ctx, v, secret); err != nil || got != credentials.DeviceID || credentials.VaultID != v {
		t.Fatalf("paired authentication failed: %v", err)
	}
	if w := pair(); w.Code != http.StatusUnauthorized {
		t.Fatalf("code replay: %d", w.Code)
	}
	// Fixed test-only key lets the isolated restore test verify decryption.
	key := bytes.Repeat([]byte{0x73}, 32)
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err = rand.Read(nonce); err != nil {
		t.Fatal(err)
	}
	aad, err := json.Marshal([]any{"jasync-envelope", 1, v, f, op, "0", "put"})
	if err != nil {
		t.Fatal(err)
	}
	plain := []byte(`{"path":"synthetic.md","content":"example"}`)
	payload := writeRequest{ID: op, FileID: f, Base: 0, Kind: "put", ProtocolVersion: 1, Nonce: nonce, Ciphertext: gcm.Seal(nil, nonce, plain, aad)}
	body, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	handler := (API{Backend: store.Store{DB: conn}}).Handler()
	request := func(method, path string, token []byte, payload []byte) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, bytes.NewReader(payload))
		r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	recoveryPath := "/v1/vaults/" + v + "/recovery"
	if w := request(http.MethodGet, recoveryPath, tokens[0], nil); w.Code != http.StatusNotFound {
		t.Fatalf("missing recovery: %d", w.Code)
	}
	enc := base64.RawURLEncoding.EncodeToString
	// Fixed synthetic recovery code and key; never use these values outside tests.
	salt := bytes.Repeat([]byte{0x31}, 16)
	recoveryNonce := bytes.Repeat([]byte{0x32}, 12)
	derived := argon2.IDKey(bytes.Repeat([]byte{0x33}, 32), salt, 3, 65536, 1, 32)
	wrapBlock, err := aes.NewCipher(derived)
	if err != nil {
		t.Fatal(err)
	}
	wrapGCM, err := cipher.NewGCM(wrapBlock)
	if err != nil {
		t.Fatal(err)
	}
	recoveryAAD, err := json.Marshal([]any{"jasync-recovery", 1, v, store.RecoveryKDF, enc(salt)})
	if err != nil {
		t.Fatal(err)
	}
	wrapped := wrapGCM.Seal(nil, recoveryNonce, bytes.Repeat([]byte{0x73}, 32), recoveryAAD)
	recovery := recoveryBody{Version: 1, VaultID: v, KDF: store.RecoveryKDF, Salt: enc(salt), Nonce: enc(recoveryNonce), Ciphertext: enc(wrapped)}
	recoveryJSON, err := json.Marshal(recovery)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if w := request(http.MethodPut, recoveryPath, tokens[0], recoveryJSON); w.Code != http.StatusNoContent {
			t.Fatalf("recovery write: %d", w.Code)
		}
	}
	if w := request(http.MethodGet, recoveryPath, tokens[1], nil); w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("recovery read: %d", w.Code)
	}
	recovery.Ciphertext = enc(bytes.Repeat([]byte{1}, 48))
	changed, err := json.Marshal(recovery)
	if err != nil {
		t.Fatal(err)
	}
	if w := request(http.MethodPut, recoveryPath, tokens[1], changed); w.Code != http.StatusConflict {
		t.Fatalf("recovery overwrite: %d", w.Code)
	}
	for i := 0; i < 2; i++ {
		w := request(http.MethodPost, "/v1/vaults/"+v+"/operations", tokens[0], body)
		if w.Code != http.StatusOK {
			t.Fatalf("write/retry: %d %s", w.Code, w.Body.String())
		}
	}
	w := request(http.MethodGet, "/v1/vaults/"+v+"/changes?after=0", tokens[1], nil)
	if w.Code != http.StatusOK {
		t.Fatalf("read: %d", w.Code)
	}
	if bytes.Contains(w.Body.Bytes(), plain) {
		t.Fatal("plaintext exposed by API")
	}
	var revisions []store.Revision
	if err = json.Unmarshal(w.Body.Bytes(), &revisions); err != nil {
		t.Fatal(err)
	}
	if len(revisions) != 1 || revisions[0].Cursor != 1 {
		t.Fatalf("unexpected revisions: %+v", revisions)
	}
	got, err := gcm.Open(nil, revisions[0].Nonce, revisions[0].Ciphertext, aad)
	if err != nil || !bytes.Equal(got, plain) {
		t.Fatalf("decrypt failed: %v", err)
	}
	if err = (store.Store{DB: conn}).Revoke(ctx, v, d2); err != nil {
		t.Fatal(err)
	}
	if w = request(http.MethodGet, "/v1/vaults/"+v+"/changes?after=0", tokens[1], nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("revoked read: %d", w.Code)
	}
	if w = request(http.MethodGet, recoveryPath, tokens[1], nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("revoked recovery read: %d", w.Code)
	}
}

func TestRestoredSyntheticRevision(t *testing.T) {
	if os.Getenv("JASYNC_RESTORE_TEST") != "1" {
		t.Skip("requires isolated restored test database")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, os.Getenv("JASYNC_TEST_DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	v := "11000000-0000-4000-8000-000000000001"
	f := "33000000-0000-4000-8000-000000000001"
	op := "44000000-0000-4000-8000-000000000001"
	var nonce, ciphertext []byte
	var count int
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM revisions WHERE vault_id=$1`, v).Scan(&count); err != nil || count != 1 {
		t.Fatalf("revision count %d: %v", count, err)
	}
	if err = conn.QueryRow(ctx, `SELECT nonce,ciphertext FROM revisions WHERE vault_id=$1 AND operation_id=$2`, v, op).Scan(&nonce, &ciphertext); err != nil {
		t.Fatal(err)
	}
	var salt, recoveryNonce, wrapped []byte
	if err = conn.QueryRow(ctx, `SELECT salt,nonce,ciphertext FROM vault_recovery_envelopes WHERE vault_id=$1`, v).Scan(&salt, &recoveryNonce, &wrapped); err != nil {
		t.Fatal(err)
	}
	derived := argon2.IDKey(bytes.Repeat([]byte{0x33}, 32), salt, 3, 65536, 1, 32)
	wrapBlock, err := aes.NewCipher(derived)
	if err != nil {
		t.Fatal(err)
	}
	wrapGCM, err := cipher.NewGCM(wrapBlock)
	if err != nil {
		t.Fatal(err)
	}
	recoveryAAD, err := json.Marshal([]any{"jasync-recovery", 1, v, store.RecoveryKDF, base64.RawURLEncoding.EncodeToString(salt)})
	if err != nil {
		t.Fatal(err)
	}
	restoredKey, err := wrapGCM.Open(nil, recoveryNonce, wrapped, recoveryAAD)
	if err != nil || !bytes.Equal(restoredKey, bytes.Repeat([]byte{0x73}, 32)) {
		t.Fatalf("recovery envelope failed: %v", err)
	}
	block, err := aes.NewCipher(bytes.Repeat([]byte{0x73}, 32))
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	aad, err := json.Marshal([]any{"jasync-envelope", 1, v, f, op, "0", "put"})
	if err != nil {
		t.Fatal(err)
	}
	plain, err := gcm.Open(nil, nonce, ciphertext, aad)
	if err != nil || !bytes.Equal(plain, []byte(`{"path":"synthetic.md","content":"example"}`)) {
		t.Fatalf("restored ciphertext cannot be decrypted: %v", err)
	}
}
