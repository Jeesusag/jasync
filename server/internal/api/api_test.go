package api

import (
	"bytes"
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"jasync/server/internal/store"
)

const vault = "10000000-0000-4000-8000-000000000001"
const device = "20000000-0000-4000-8000-000000000001"

type fakeBackend struct {
	op      store.Operation
	revoked bool
}

func (f *fakeBackend) Authenticate(_ context.Context, v string, token []byte) (string, error) {
	if v != vault || len(token) != 32 || token[0] != 42 || f.revoked {
		return "", store.ErrUnauthorized
	}
	return device, nil
}
func (f *fakeBackend) Apply(_ context.Context, op store.Operation) (int64, error) {
	f.op = op
	if f.revoked {
		return 0, store.ErrUnauthorized
	}
	return 7, nil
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
