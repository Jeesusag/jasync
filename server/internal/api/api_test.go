package api

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"jasync/server/internal/store"
)

const vault = "10000000-0000-4000-8000-000000000001"
const device = "20000000-0000-4000-8000-000000000001"

type fakeBackend struct {
	op       store.Operation
	revoked  bool
	applyErr error
}

func TestConditionalWriteRequiresSupportingBackend(t *testing.T) {
	b := &fakeBackend{}
	token := make([]byte, 32)
	token[0] = 42
	body := `{"operation_id":"40000000-0000-4000-8000-000000000001","file_id":"30000000-0000-4000-8000-000000000001","base_revision":"0","kind":"put","protocol_version":2,"payload_format":1,"nonce":"AAAAAAAAAAAAAAAA","ciphertext":"AAAAAAAAAAAAAAAAAAAAAA=="}`
	r := httptest.NewRequest(http.MethodPost, "/v2/vaults/"+vault+"/operations", strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
	r.Header.Set("Jasync-If-Vault-Cursor", "0")
	w := httptest.NewRecorder()
	(API{Backend: b}).Handler().ServeHTTP(w, r)
	if w.Code != http.StatusServiceUnavailable || b.op.ID != "" {
		t.Fatalf("unsupported conditional write: %d", w.Code)
	}
}

type cancelTestBackend struct {
	fakeBackend
	err       error
	operation string
}

type fullCapabilityBackend struct{ cancelTestBackend }

type digestBackend struct {
	fakeBackend
	revision              store.Revision
	seenVault, seenDevice string
}

func (b *digestBackend) Revision(_ context.Context, vaultID, deviceID string, cursor int64) (store.Revision, error) {
	b.seenVault, b.seenDevice = vaultID, deviceID
	if cursor != b.revision.Cursor {
		return store.Revision{}, store.ErrNotFound
	}
	return b.revision, nil
}
func (*digestBackend) History(context.Context, string, string, string, int64) ([]store.Revision, error) {
	return nil, nil
}

func TestRevisionDigestEndpoint(t *testing.T) {
	b := &digestBackend{revision: store.Revision{Cursor: 1, FileID: "30000000-0000-4000-8000-000000000001", OperationID: "40000000-0000-4000-8000-000000000001", DeviceID: device, Kind: "put", ProtocolVersion: 1, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}}
	h := (API{Backend: b}).Handler()
	token := make([]byte, 32)
	token[0] = 42
	request := func(cursor string, auth bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/revisions/"+cursor+"/digest", nil)
		if auth {
			r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	if w := request("1", false); w.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated: %d", w.Code)
	}
	if w := request("01", true); w.Code != http.StatusBadRequest {
		t.Fatalf("invalid cursor: %d", w.Code)
	}
	if w := request("2", true); w.Code != http.StatusNotFound {
		t.Fatalf("missing revision: %d", w.Code)
	}
	w := request("1", true)
	var result struct {
		Cursor string `json:"cursor"`
		Digest []byte `json:"digest"`
	}
	if w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(w.Body.Bytes(), &result) != nil {
		t.Fatalf("response: %d %s", w.Code, w.Body.String())
	}
	want := store.RevisionDigest(vault, b.revision)
	if result.Cursor != "1" || !bytes.Equal(result.Digest, want[:]) || b.seenVault != vault || b.seenDevice != device {
		t.Fatal("wrong digest or authorization scope")
	}
}

func (*fullCapabilityBackend) SnapshotPage(context.Context, string, string, *int64, *string) (int64, []store.Revision, error) {
	return 0, nil, nil
}

type strictSecurityBackend struct {
	fakeBackend
	recoveries, pairings int
}

func (b *strictSecurityBackend) SetRecovery(context.Context, string, string, store.RecoveryEnvelope) error {
	b.recoveries++
	return nil
}
func (b *strictSecurityBackend) GetRecovery(context.Context, string, string) (store.RecoveryEnvelope, error) {
	return store.RecoveryEnvelope{}, nil
}
func (b *strictSecurityBackend) RedeemPairing(context.Context, []byte) (store.PairingResult, error) {
	b.pairings++
	return store.PairingResult{}, nil
}

func TestSecurityEndpointsRejectAmbiguousObjects(t *testing.T) {
	b := &strictSecurityBackend{}
	handler := (API{Backend: b}).Handler()
	token := make([]byte, 32)
	token[0] = 42
	encode := base64.RawURLEncoding.EncodeToString
	recovery := `{"version":1,"vault_id":"` + vault + `","kdf":"synthetic","salt":"` + encode(make([]byte, 16)) + `","nonce":"` + encode(make([]byte, 12)) + `","ciphertext":"` + encode(make([]byte, 48)) + `"}`
	code := encode(make([]byte, 32))
	request := func(method, path, body string) int {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+encode(token))
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w.Code
	}
	for _, body := range []string{strings.TrimSuffix(recovery, "}") + `,"kdf":"other"}`, strings.TrimSuffix(recovery, "}") + `,"\u006bdf":"other"}`, strings.Replace(recovery, `"version":1,`, "", 1), recovery + ` {}`, strings.TrimSuffix(recovery, "}") + `,"unknown":1}`} {
		if status := request("PUT", "/v1/vaults/"+vault+"/recovery", body); status != http.StatusBadRequest || b.recoveries != 0 {
			t.Fatalf("ambiguous recovery accepted: %d", status)
		}
	}
	for _, body := range []string{`{"code":"` + code + `","code":"` + code + `"}`, `{"code":"` + code + `","\u0063ode":"` + code + `"}`, `{}`, `{"code":"` + code + `"} {}`, `{"code":"` + code + `","unknown":1}`} {
		if status := request("POST", "/v1/pair/redeem", body); status != http.StatusBadRequest || b.pairings != 0 {
			t.Fatalf("ambiguous pairing accepted: %d", status)
		}
	}
	if status := request("PUT", "/v1/vaults/"+vault+"/recovery", recovery); status != http.StatusNoContent || b.recoveries != 1 {
		t.Fatalf("valid recovery rejected: %d", status)
	}
	handler = (API{Backend: b}).Handler() // Start a fresh pairing rate-limit window.
	if status := request("POST", "/v1/pair/redeem", `{"code":"`+code+`"}`); status != http.StatusOK || b.pairings != 1 {
		t.Fatalf("valid pairing rejected: %d", status)
	}
}

func (b *cancelTestBackend) CancelOperation(_ context.Context, _, _, operation string) error {
	b.operation = operation
	return b.err
}

func (b *cancelTestBackend) VerifyCancellation(_ context.Context, _, _, operation string) error {
	b.operation = operation
	return b.err
}

func TestCancelOperationEndpoint(t *testing.T) {
	b := &cancelTestBackend{}
	h := (API{Backend: b}).Handler()
	id := "30000000-0000-4000-8000-000000000001"
	token := make([]byte, 32)
	token[0] = 42
	request := func(id, auth string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/v1/vaults/"+vault+"/operations/"+id+"/cancel", nil)
		r.Header.Set("Authorization", auth)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	valid := "Bearer " + base64.RawURLEncoding.EncodeToString(token)
	if w := request(id, ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated cancellation: %d", w.Code)
	}
	if w := request("invalid", valid); w.Code != http.StatusBadRequest {
		t.Fatalf("invalid operation id: %d", w.Code)
	}
	if w := request(id, valid); w.Code != http.StatusNoContent || b.operation != id {
		t.Fatalf("valid cancellation: %d", w.Code)
	}
	read := func(auth string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/operations/"+id+"/cancel", nil)
		r.Header.Set("Authorization", auth)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	if w := read(""); w.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated readback: %d", w.Code)
	}
	if w := read(valid); w.Code != http.StatusNoContent || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("readback: %d", w.Code)
	}
	b.err = store.ErrNotFound
	if w := read(valid); w.Code != http.StatusNotFound {
		t.Fatalf("missing cancellation readback: %d", w.Code)
	}
	b.err = store.ErrConflict
	if w := request(id, valid); w.Code != http.StatusConflict {
		t.Fatalf("committed operation: %d", w.Code)
	}
}

func TestCancellationCapabilityRequiresAuthenticationAndBackendSupport(t *testing.T) {
	token := make([]byte, 32)
	token[0] = 42
	request := func(backend Backend, auth bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/capabilities", nil)
		if auth {
			r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
		}
		w := httptest.NewRecorder()
		(API{Backend: backend}).Handler().ServeHTTP(w, r)
		return w
	}
	if w := request(&cancelTestBackend{}, false); w.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated capabilities: %d", w.Code)
	}
	if w := request(&fakeBackend{}, true); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"operation_cancellation":0`) {
		t.Fatalf("unsupported backend: %d %s", w.Code, w.Body.String())
	}
	if w := request(&fakeBackend{}, true); !strings.Contains(w.Body.String(), `"vault_cursor_precondition":0`) {
		t.Fatalf("unsupported cursor precondition: %d %s", w.Code, w.Body.String())
	}
	if w := request(&cancelTestBackend{}, true); w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Body.String(), `"operation_cancellation":1`) {
		t.Fatalf("supported backend: %d %s", w.Code, w.Body.String())
	}
	if w := request(&fullCapabilityBackend{}, true); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"revision_protocol":1`) || !strings.Contains(w.Body.String(), `"snapshot":1`) {
		t.Fatalf("full backend: %d %s", w.Code, w.Body.String())
	}
}

func TestDeviceIdentityRequiresScopedActiveCredential(t *testing.T) {
	token := make([]byte, 32)
	token[0] = 42
	backend := &fakeBackend{}
	h := (API{Backend: backend}).Handler()
	request := func(target string, auth bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/v1/vaults/"+target+"/device-identity", nil)
		if auth {
			r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	if got := request(vault, false).Code; got != http.StatusUnauthorized {
		t.Fatalf("missing credential: %d", got)
	}
	if got := request("10000000-0000-4000-8000-000000000002", true).Code; got != http.StatusUnauthorized {
		t.Fatalf("foreign vault: %d", got)
	}
	w := request(vault, true)
	if w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-store" || strings.TrimSpace(w.Body.String()) != `{"vault_id":"`+vault+`","device_id":"`+device+`"}` {
		t.Fatalf("identity response: %d %s", w.Code, w.Body.String())
	}
	backend.revoked = true
	if got := request(vault, true).Code; got != http.StatusUnauthorized {
		t.Fatalf("revoked: %d", got)
	}
}

func (f *fakeBackend) Authenticate(_ context.Context, v string, token []byte) (string, error) {
	if v != vault || len(token) != 32 || token[0] != 42 || f.revoked {
		return "", store.ErrUnauthorized
	}
	return device, nil
}
func (f *fakeBackend) Apply(_ context.Context, op store.Operation) (int64, error) {
	f.op = op
	if f.applyErr != nil {
		return 0, f.applyErr
	}
	if f.revoked {
		return 0, store.ErrUnauthorized
	}
	return 7, nil
}

func TestQuotaResponseIsDistinctFromTransientRateLimit(t *testing.T) {
	fake := &fakeBackend{applyErr: store.ErrQuota}
	handler := (API{Backend: fake}).Handler()
	token := make([]byte, 32)
	token[0] = 42
	body := `{"operation_id":"30000000-0000-4000-8000-000000000001","file_id":"40000000-0000-4000-8000-000000000001","base_revision":"0","kind":"put","protocol_version":1,"nonce":"AAAAAAAAAAAAAAAA","ciphertext":"AAAAAAAAAAAAAAAAAAAAAA=="}`
	r := httptest.NewRequest(http.MethodPost, "/v1/vaults/"+vault+"/operations", strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	if w.Code != http.StatusTooManyRequests || strings.TrimSpace(w.Body.String()) != "quota exceeded" || w.Header().Get("Retry-After") != "" {
		t.Fatalf("quota response: %d %q", w.Code, w.Body.String())
	}
}

func TestWriteRejectsAmbiguousJSONBeforeApplying(t *testing.T) {
	fake := &fakeBackend{}
	handler := (API{Backend: fake}).Handler()
	token := make([]byte, 32)
	token[0] = 42
	valid := `{"operation_id":"30000000-0000-4000-8000-000000000001","file_id":"40000000-0000-4000-8000-000000000001","base_revision":"0","kind":"put","protocol_version":1,"nonce":"AAAAAAAAAAAAAAAA","ciphertext":"AAAAAAAAAAAAAAAAAAAAAA=="}`
	cases := []string{
		strings.TrimSuffix(valid, "}") + `,"kind":"delete"}`,
		strings.TrimSuffix(valid, "}") + `,"\u006bind":"delete"}`,
		strings.Replace(valid, `"base_revision":"0",`, "", 1),
		strings.Replace(valid, `"base_revision":"0"`, `"base_revision":"00"`, 1),
		strings.Replace(valid, `"base_revision":"0"`, `"base_revision":0`, 1),
		strings.TrimSuffix(valid, "}") + `,"unknown":1}`,
		valid + ` {}`,
	}
	for _, body := range cases {
		fake.op = store.Operation{}
		r := httptest.NewRequest(http.MethodPost, "/v1/vaults/"+vault+"/operations", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != http.StatusBadRequest || fake.op.ID != "" {
			t.Fatalf("ambiguous request applied: status %d", w.Code)
		}
	}
}

func TestWriteStillRejectsOversizedBody(t *testing.T) {
	fake := &fakeBackend{}
	handler := (API{Backend: fake}).Handler()
	token := make([]byte, 32)
	token[0] = 42
	body := `{"ciphertext":"` + strings.Repeat("A", maxRequest) + `"}`
	r := httptest.NewRequest(http.MethodPost, "/v1/vaults/"+vault+"/operations", strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	if w.Code != http.StatusRequestEntityTooLarge || fake.op.ID != "" {
		t.Fatalf("oversized request: %d", w.Code)
	}
}
func (f *fakeBackend) Changes(_ context.Context, v, d string, after int64, limit int) ([]store.Revision, error) {
	if f.revoked || v != vault || d != device {
		return nil, store.ErrUnauthorized
	}
	return []store.Revision{{Cursor: after + 1}}, nil
}

func TestAuthenticationAndDeviceIdentity(t *testing.T) {
	fake := &fakeBackend{}
	handler := (API{Backend: fake}).Handler()
	body := `{"operation_id":"30000000-0000-4000-8000-000000000001","file_id":"40000000-0000-4000-8000-000000000001","base_revision":"0","kind":"put","protocol_version":1,"nonce":"AAAAAAAAAAAAAAAA","ciphertext":"AAAAAAAAAAAAAAAAAAAAAA=="}`
	request := func(auth, data string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/v1/vaults/"+vault+"/operations", strings.NewReader(data))
		if auth != "" {
			r.Header.Set("Authorization", auth)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	if w := request("", body); w.Code != http.StatusUnauthorized {
		t.Fatalf("missing token: %d", w.Code)
	}
	token := make([]byte, 32)
	token[0] = 42
	auth := "Bearer " + base64.RawURLEncoding.EncodeToString(token)
	if w := request(auth, body); w.Code != http.StatusOK || fake.op.DeviceID != device || fake.op.VaultID != vault {
		t.Fatalf("valid request: %d %+v", w.Code, fake.op)
	}
	if w := request(auth, strings.TrimSuffix(body, "}")+`,"device_id":"attacker"}`); w.Code != http.StatusBadRequest {
		t.Fatalf("client identity accepted: %d", w.Code)
	}
	if w := request(auth, body+` {}`); w.Code != http.StatusBadRequest {
		t.Fatalf("extra JSON accepted: %d", w.Code)
	}
	fake.revoked = true
	if w := request(auth, body); w.Code != http.StatusUnauthorized {
		t.Fatalf("revoked token: %d", w.Code)
	}
}

func TestAuthenticationFailuresAreBoundedWithoutChargingSuccesses(t *testing.T) {
	handler := (API{Backend: &fakeBackend{}}).Handler()
	token := make([]byte, 32)
	token[0] = 42
	request := func(remote, auth string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/changes?after=0", nil)
		r.RemoteAddr = remote
		r.Header.Set("Authorization", auth)
		r.Header.Set("X-Forwarded-For", "198.51.100.2")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	valid := "Bearer " + base64.RawURLEncoding.EncodeToString(token)
	for i := 0; i < 100; i++ {
		if w := request("192.0.2.10:1000", valid); w.Code != http.StatusOK {
			t.Fatalf("valid request %d: %d", i, w.Code)
		}
	}
	for i := 0; i < 60; i++ {
		if w := request("192.0.2.10:1000", "Bearer invalid"); w.Code != http.StatusUnauthorized {
			t.Fatalf("invalid request %d: %d", i, w.Code)
		}
	}
	if w := request("192.0.2.10:2000", valid); w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Fatalf("shared address must be limited: %d", w.Code)
	}
	if w := request("192.0.2.11:1000", valid); w.Code != http.StatusOK {
		t.Fatalf("other address should remain available: %d", w.Code)
	}
}

func TestChangesValidation(t *testing.T) {
	fake := &fakeBackend{}
	handler := (API{Backend: fake}).Handler()
	token := make([]byte, 32)
	token[0] = 42
	for _, tc := range []struct {
		query string
		want  int
	}{{"?after=0", 200}, {"?after=-1", 400}, {"?after=01", 400}, {"?after=oops", 400}} {
		r := httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/changes"+tc.query, bytes.NewReader(nil))
		r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Fatalf("%s: %d", tc.query, w.Code)
		}
	}
}
