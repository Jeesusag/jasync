package api

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"golang.org/x/crypto/argon2"
	"jasync/server/internal/dbrole"
	"jasync/server/internal/store"
	"jasync/server/migrations"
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
	if err = migrations.Apply(ctx, conn); err != nil {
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
	// Retain a synthetic cancellation so restore exercises its database fence.
	if err = (store.Store{DB: conn}).CancelOperation(ctx, v, d1, "44000000-0000-4000-8000-000000000099"); err != nil {
		t.Fatal(err)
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
	// Deterministic synthetic inputs let a separate restore process replay the
	// exact association created before the backup; these are never real secrets.
	retryCode := bytes.Repeat([]byte{0x4d}, 32)
	retryHash := sha256.Sum256(retryCode)
	if _, err = conn.Exec(ctx, `INSERT INTO pairing_codes(code_hash,vault_id,issued_by,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '10 minutes')`, retryHash[:], v, d1); err != nil {
		t.Fatal(err)
	}
	defer clear(retryCode)
	retryToken := bytes.Repeat([]byte{0x47}, 32)
	retryDevice := "22000000-0000-4000-8000-000000000099"
	retryBody, err := json.Marshal(map[string]string{"code": base64.RawURLEncoding.EncodeToString(retryCode), "device_id": retryDevice, "token": base64.RawURLEncoding.EncodeToString(retryToken)})
	if err != nil {
		t.Fatal(err)
	}
	retryHandler := (API{Backend: store.Store{DB: conn}}).Handler()
	for i := 0; i < 2; i++ {
		r := httptest.NewRequest(http.MethodPost, "/v1/pair/redeem-retryable", bytes.NewReader(retryBody))
		w := httptest.NewRecorder()
		retryHandler.ServeHTTP(w, r)
		if w.Code != http.StatusOK {
			t.Fatalf("retryable HTTP pairing %d: %d", i, w.Code)
		}
	}
	if got, err := (store.Store{DB: conn}).Authenticate(ctx, v, retryToken); err != nil || got != retryDevice {
		t.Fatalf("retryable device authentication: %v", err)
	}
	cancelCode, err := (store.Store{DB: conn}).IssuePairing(ctx, v, d1)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(cancelCode)
	cancelBody, err := json.Marshal(map[string]string{"code": base64.RawURLEncoding.EncodeToString(cancelCode), "device_id": "22000000-0000-4000-8000-000000000098", "token": base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x49}, 32))})
	if err != nil {
		t.Fatal(err)
	}
	cancelHandler := (API{Backend: store.Store{DB: conn}}).Handler()
	sendPair := func(path string, payload []byte) int {
		w := httptest.NewRecorder()
		cancelHandler.ServeHTTP(w, httptest.NewRequest(http.MethodPost, path, bytes.NewReader(payload)))
		return w.Code
	}
	for i := 0; i < 2; i++ {
		if status := sendPair("/v1/pair/cancel-retryable", cancelBody); status != http.StatusNoContent {
			t.Fatalf("pair cancellation %d: %d", i, status)
		}
	}
	if status := sendPair("/v1/pair/redeem-retryable", cancelBody); status != http.StatusUnauthorized {
		t.Fatalf("cancelled pairing redeemed: %d", status)
	}
	if status := sendPair("/v1/pair/cancel-retryable", retryBody); status != http.StatusConflict {
		t.Fatalf("redeemed pairing cancellation: %d", status)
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
	capabilityPath := "/v1/vaults/" + v + "/device-capabilities"
	if w := request(http.MethodPut, capabilityPath, tokens[0], []byte(`{"folder_v4":false}`)); w.Code != http.StatusNoContent {
		t.Fatalf("first device declaration: %d", w.Code)
	}
	if w := request(http.MethodPut, capabilityPath, tokens[1], []byte(`{"folder_v4":true}`)); w.Code != http.StatusNoContent {
		t.Fatalf("second device declaration: %d", w.Code)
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
	if _, err = conn.Exec(ctx, `ALTER TABLE revisions DISABLE TRIGGER jasync_reserve_revision_operation`); err != nil {
		t.Fatal(err)
	}
	defer conn.Exec(context.Background(), `ALTER TABLE revisions ENABLE TRIGGER jasync_reserve_revision_operation`)
	if w := request(http.MethodPost, "/v1/vaults/"+v+"/operations", tokens[0], body); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("write with disabled trigger: %d", w.Code)
	}
	if w := request(http.MethodPost, "/v1/vaults/"+v+"/operations/44000000-0000-4000-8000-000000000098/cancel", tokens[0], nil); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("cancellation with disabled trigger: %d", w.Code)
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE revisions ENABLE TRIGGER jasync_reserve_revision_operation`); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		w := request(http.MethodPost, "/v1/vaults/"+v+"/operations", tokens[0], body)
		if w.Code != http.StatusOK {
			t.Fatalf("write/retry: %d %s", w.Code, w.Body.String())
		}
	}
	w := request(http.MethodGet, "/v1/vaults/"+v+"/changes?after=0", tokens[1], nil)
	if cursor := request(http.MethodGet, "/v1/vaults/"+v+"/cursor", tokens[1], nil); cursor.Code != http.StatusOK || cursor.Body.String() != "{\"cursor\":\"1\"}\n" || cursor.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("legacy cursor read: %d %s", cursor.Code, cursor.Body.String())
	}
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
	// A separate synthetic vault exercises the new metadata through backup.
	v2 := syntheticV2Operation(t)
	s := store.Store{DB: conn}
	if err = s.Bootstrap(ctx, v2.VaultID, v2.DeviceID, bytes.Repeat([]byte{0x65}, 32)); err != nil {
		t.Fatal(err)
	}
	if err = s.SetRecovery(ctx, v2.VaultID, v2.DeviceID, syntheticV2Recovery(t, v2.VaultID)); err != nil {
		t.Fatal(err)
	}
	if err = s.SetFolderCapability(ctx, v2.VaultID, v2.DeviceID, true); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, v2.VaultID); err != nil {
		t.Fatal(err)
	}
	if cursor, err := s.ApplyFolderV4(ctx, v2); err != nil || cursor != 1 {
		t.Fatalf("seed v2 revision: %d %v", cursor, err)
	}
	// The isolated backup must retain a disable receipt even after recovery.
	offVault := "abf00000-0000-4000-8000-000000000001"
	if err = s.Bootstrap(ctx, offVault, "abf00000-0000-4000-8000-000000000002", bytes.Repeat([]byte{0xfa}, 32)); err != nil {
		t.Fatal(err)
	}
	if err = s.DisableVaultAccess(ctx, offVault, "abf00000-0000-4000-8000-000000000003"); err != nil {
		t.Fatal(err)
	}
	if err = s.RecoverVaultAccess(ctx, offVault, "abf00000-0000-4000-8000-000000000004", bytes.Repeat([]byte{0xfb}, 32)); err != nil {
		t.Fatal(err)
	}
}

func syntheticV2Operation(t *testing.T) store.Operation {
	t.Helper()
	op := store.Operation{VaultID: "ed000000-0000-4000-8000-000000000001", DeviceID: "ed000000-0000-4000-8000-000000000002", ID: "ed000000-0000-4000-8000-000000000003", FileID: "ed000000-0000-4000-8000-000000000004", Kind: "put", ProtocolVersion: 2, PayloadFormat: 4, CheckVaultCursor: true, Nonce: bytes.Repeat([]byte{0x61}, 12)}
	// Fixed key material and nonce are strictly synthetic, for deterministic backup
	// replay only. Never reuse these values in product data.
	info, err := json.Marshal([]any{"jasync-content", 1, op.VaultID, op.DeviceID})
	if err != nil {
		t.Fatal(err)
	}
	key, err := hkdf.Key(sha256.New, bytes.Repeat([]byte{0x72}, 32), []byte("jasync-hkdf-v1"), string(info), 32)
	if err != nil {
		t.Fatal(err)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	aad, err := json.Marshal([]any{"jasync-envelope", 2, op.VaultID, op.DeviceID, op.FileID, op.ID, "0", op.Kind, op.PayloadFormat})
	if err != nil {
		t.Fatal(err)
	}
	op.Ciphertext = gcm.Seal(nil, op.Nonce, []byte(`{"version":4,"type":"folder","action":"create","path":"synthetic-empty"}`), aad)
	return op
}

func syntheticV2Recovery(t *testing.T, vault string) store.RecoveryEnvelope {
	t.Helper()
	salt, nonce := bytes.Repeat([]byte{0x41}, 16), bytes.Repeat([]byte{0x42}, 12)
	derived := argon2.IDKey(bytes.Repeat([]byte{0x43}, 32), salt, 3, 65536, 1, 32)
	block, err := aes.NewCipher(derived)
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	aad, err := json.Marshal([]any{"jasync-recovery", 1, vault, store.RecoveryKDF, base64.RawURLEncoding.EncodeToString(salt)})
	if err != nil {
		t.Fatal(err)
	}
	return store.RecoveryEnvelope{Version: 1, KDF: store.RecoveryKDF, Salt: salt, Nonce: nonce, Ciphertext: gcm.Seal(nil, nonce, bytes.Repeat([]byte{0x72}, 32), aad)}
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
	if os.Getenv("JASYNC_RESTORE_RESTRICTED") == "1" {
		if err = dbrole.VerifyCurrent(ctx, conn, "jasync_restore_api"); err != nil {
			t.Fatalf("restored API role: %v", err)
		}
	}
	if err = migrations.Verify(ctx, conn); err != nil {
		t.Fatalf("restored schema verification: %v", err)
	}
	if os.Getenv("JASYNC_RESTORE_RESTRICTED") != "1" {
		restored := store.Store{DB: conn}
		vault, operation := "abf00000-0000-4000-8000-000000000001", "abf00000-0000-4000-8000-000000000003"
		if err = restored.DisableVaultAccess(ctx, vault, operation); err != nil {
			t.Fatalf("restored disable receipt: %v", err)
		}
		if got, err := restored.Authenticate(ctx, vault, bytes.Repeat([]byte{0xfb}, 32)); err != nil || got != "abf00000-0000-4000-8000-000000000004" {
			t.Fatalf("restored receipt replay revoked device: %v", err)
		}
	}
	v2 := syntheticV2Operation(t)
	restoredV2 := store.Store{DB: conn}
	versioned, err := restoredV2.RevisionFolderV4(ctx, v2.VaultID, v2.DeviceID, 1)
	if err != nil || versioned.ProtocolVersion != 2 || versioned.PayloadFormat == nil || *versioned.PayloadFormat != v2.PayloadFormat || !bytes.Equal(versioned.Nonce, v2.Nonce) || !bytes.Equal(versioned.Ciphertext, v2.Ciphertext) {
		t.Fatalf("restored v2 revision metadata or content differs: %v", err)
	}
	server := httptest.NewServer((API{Backend: restoredV2}).Handler())
	defer server.Close()
	client := exec.CommandContext(ctx, "node", "../../../plugin/tests/verify-restored-v2.mjs")
	client.Env = append(os.Environ(), "JASYNC_TEST_RESTORE_URL="+server.URL, "JASYNC_TEST_RESTORE_TOKEN="+base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x65}, 32)))
	if output, err := client.CombinedOutput(); err != nil {
		t.Fatalf("restored v2 revision failed client authentication: %v\n%s", err, output)
	}
	if cursor, err := restoredV2.ApplyFolderV4(ctx, v2); err != nil || cursor != 1 {
		t.Fatalf("restored v2 retry: %d %v", cursor, err)
	}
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
	var disposition string
	if err = conn.QueryRow(ctx, `SELECT disposition FROM operation_dispositions WHERE vault_id=$1 AND operation_id=$2`, v, op).Scan(&disposition); err != nil || disposition != "revision" {
		t.Fatalf("revision fence missing: %s %v", disposition, err)
	}
	cancelled := "44000000-0000-4000-8000-000000000099"
	if err = conn.QueryRow(ctx, `SELECT disposition FROM operation_dispositions WHERE vault_id=$1 AND operation_id=$2`, v, cancelled).Scan(&disposition); err != nil || disposition != "cancelled" {
		t.Fatalf("cancellation fence missing: %s %v", disposition, err)
	}
	restored := store.Store{DB: conn}
	owner := "22000000-0000-4000-8000-000000000001"
	retryCode := bytes.Repeat([]byte{0x4d}, 32)
	retryToken := bytes.Repeat([]byte{0x47}, 32)
	retryDevice := "22000000-0000-4000-8000-000000000099"
	for i := 0; i < 2; i++ {
		paired, err := restored.RedeemPairingRetryable(ctx, retryCode, retryDevice, retryToken)
		if err != nil || paired.VaultID != v || paired.DeviceID != retryDevice {
			t.Fatalf("restored pairing replay %d: %v", i, err)
		}
	}
	wrongToken := bytes.Repeat([]byte{0x48}, 32)
	if _, err = restored.RedeemPairingRetryable(ctx, retryCode, retryDevice, wrongToken); !errors.Is(err, store.ErrUnauthorized) {
		t.Fatalf("restored pairing accepted another credential: %v", err)
	}
	capabilities, err := restored.FolderCapabilities(ctx, v, owner)
	if err != nil || len(capabilities) != 3 {
		t.Fatalf("restored capability inventory: count=%d error=%v", len(capabilities), err)
	}
	var ownerFalse, otherUnknown bool
	for _, item := range capabilities {
		if item.DeviceID == owner {
			ownerFalse = item.FolderV4 != nil && !*item.FolderV4
		} else {
			otherUnknown = item.FolderV4 == nil
		}
	}
	if !ownerFalse || !otherUnknown {
		t.Fatal("restored declarations differ from synthetic source")
	}
	var revokedTrue bool
	if err = conn.QueryRow(ctx, `SELECT revoked_at IS NOT NULL AND folder_v4_supported IS TRUE FROM devices WHERE vault_id=$1 AND id=$2`, v, "22000000-0000-4000-8000-000000000002").Scan(&revokedTrue); err != nil || !revokedTrue {
		t.Fatalf("restored revoked declaration: %v", err)
	}
	if err = restored.VerifyCancellation(ctx, v, owner, cancelled); err != nil {
		t.Fatalf("restored cancellation readback: %v", err)
	}
	if err = restored.VerifyCancellation(ctx, v, "22000000-0000-4000-8000-000000000002", cancelled); !errors.Is(err, store.ErrUnauthorized) {
		t.Fatalf("revoked device accepted after restore: %v", err)
	}
	if err = restored.VerifyCancellation(ctx, v, owner, op); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("restored revision accepted as cancellation: %v", err)
	}
	if err = restored.VerifyCancellation(ctx, v, owner, "44000000-0000-4000-8000-000000000098"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("missing cancellation accepted: %v", err)
	}
	tx, err := conn.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	_, err = tx.Exec(ctx, `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,nonce,ciphertext) VALUES($1,99,$2,0,$3,$4,'put',1,$5,$6)`, v, f, "22000000-0000-4000-8000-000000000001", cancelled, make([]byte, 12), make([]byte, 16))
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "23505" {
		tx.Rollback(ctx)
		t.Fatalf("restored cancellation trigger did not block revision: %v", err)
	}
	if err = tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{`UPDATE revisions SET ciphertext=ciphertext WHERE vault_id=$1`, `DELETE FROM operation_dispositions WHERE vault_id=$1`} {
		tx, err := conn.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		_, mutationErr := tx.Exec(ctx, statement, v)
		if err = tx.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		var rejected *pgconn.PgError
		expectedCode := "55000"
		if os.Getenv("JASYNC_RESTORE_RESTRICTED") == "1" {
			expectedCode = "42501"
		}
		if !errors.As(mutationErr, &rejected) || rejected.Code != expectedCode {
			t.Fatalf("restored history protection missing: %v", mutationErr)
		}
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
