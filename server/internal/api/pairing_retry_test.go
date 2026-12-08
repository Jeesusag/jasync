package api

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"jasync/server/internal/store"
)

type retryPairBackend struct {
	fakeBackend
	calls int
	err   error
}

type folderPairBackend struct {
	fakeBackend
	calls int
	err   error
}

func (b *folderPairBackend) RedeemPairingWithFolderSupport(_ context.Context, code []byte, id string, token []byte) (store.PairingResult, error) {
	b.calls++
	if len(code) != 32 || len(token) != 32 || id != device {
		return store.PairingResult{}, errors.New("unexpected input")
	}
	return store.PairingResult{VaultID: vault, DeviceID: id}, b.err
}

func TestFolderPairingContractAndSharedLimit(t *testing.T) {
	b := &folderPairBackend{}
	h := (API{Backend: b}).Handler()
	encoded := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	body := `{"code":"` + encoded + `","device_id":"` + device + `","token":"` + encoded + `"}`
	request := func(path, value string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, path, strings.NewReader(value)))
		return w
	}
	path := "/v1/pair/redeem-folder-v4"
	if w := request(path, body+` {}`); w.Code != http.StatusBadRequest || b.calls != 0 || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("ambiguous request: %d", w.Code)
	}
	if w := request(path, body); w.Code != http.StatusOK || b.calls != 1 || w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Body.String(), encoded) {
		t.Fatalf("response: %d", w.Code)
	}
	b.err = store.ErrUnauthorized
	if w := request(path, body); w.Code != http.StatusUnauthorized {
		t.Fatalf("unauthorized: %d", w.Code)
	}
	b.err = errors.New("synthetic backend error")
	if w := request(path, body); w.Code != http.StatusServiceUnavailable || strings.Contains(w.Body.String(), "synthetic") {
		t.Fatalf("backend error: %d", w.Code)
	}
	if w := request(path, strings.Replace(body, device, "invalid", 1)); w.Code != http.StatusUnauthorized || b.calls != 3 {
		t.Fatalf("invalid input: %d", w.Code)
	}
	if w := request("/v1/pair/cancel-retryable", body); w.Code != http.StatusTooManyRequests {
		t.Fatalf("limit not shared: %d", w.Code)
	}
	h = (API{Backend: &fakeBackend{}}).Handler()
	if w := request(path, body); w.Code != http.StatusServiceUnavailable || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("unsupported backend: %d", w.Code)
	}
}

type cancelPairBackend struct {
	fakeBackend
	calls int
	err   error
}

func (b *cancelPairBackend) CancelPairingRetryable(_ context.Context, code []byte, id string, token []byte) error {
	b.calls++
	if len(code) != 32 || len(token) != 32 || id != device {
		return errors.New("unexpected inputs")
	}
	return b.err
}

func TestCancelPairingContract(t *testing.T) {
	b := &cancelPairBackend{}
	h := (API{Backend: b}).Handler()
	encoded := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	body := `{"code":"` + encoded + `","device_id":"` + device + `","token":"` + encoded + `"}`
	request := func(value string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/v1/pair/cancel-retryable", strings.NewReader(value)))
		return w
	}
	if w := request(body + ` {}`); w.Code != http.StatusBadRequest || b.calls != 0 || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("ambiguous request: %d", w.Code)
	}
	if w := request(body); w.Code != http.StatusNoContent || w.Body.Len() != 0 || b.calls != 1 {
		t.Fatalf("cancel response: %d", w.Code)
	}
	b.err = store.ErrConflict
	if w := request(body); w.Code != http.StatusConflict || strings.Contains(w.Body.String(), encoded) {
		t.Fatalf("conflict response: %d", w.Code)
	}
	b.err = store.ErrUnauthorized
	if w := request(body); w.Code != http.StatusUnauthorized {
		t.Fatalf("unauthorized response: %d", w.Code)
	}
	b.err = errors.New("synthetic secret")
	if w := request(body); w.Code != http.StatusServiceUnavailable || strings.Contains(w.Body.String(), "synthetic") {
		t.Fatalf("backend failure: %d", w.Code)
	}
	if w := request(body); w.Code != http.StatusTooManyRequests {
		t.Fatalf("rate limit: %d", w.Code)
	}
}

func (b *retryPairBackend) RedeemPairingRetryable(_ context.Context, code []byte, id string, token []byte) (store.PairingResult, error) {
	b.calls++
	if len(code) != 32 || len(token) != 32 || id != device {
		return store.PairingResult{}, errors.New("unexpected inputs")
	}
	return store.PairingResult{VaultID: vault, DeviceID: id}, b.err
}

func TestRetryablePairingContractAndSharedLimit(t *testing.T) {
	b := &retryPairBackend{}
	h := (API{Backend: b}).Handler()
	encoded := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	body := `{"code":"` + encoded + `","device_id":"` + device + `","token":"` + encoded + `"}`
	request := func(path, value string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, path, strings.NewReader(value))
		h.ServeHTTP(w, r)
		return w
	}
	path := "/v1/pair/redeem-retryable"
	for _, invalid := range []string{`{}`, strings.TrimSuffix(body, "}") + `,"code":"` + encoded + `"}`, body + ` {}`, strings.TrimSuffix(body, "}") + `,"extra":1}`} {
		w := request(path, invalid)
		if w.Code != http.StatusBadRequest || b.calls != 0 || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("ambiguous request accepted: %d", w.Code)
		}
	}
	w := request(path, body)
	if w.Code != http.StatusOK || b.calls != 1 || w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Body.String(), encoded) || !strings.Contains(w.Body.String(), vault) {
		t.Fatalf("response: %d %s", w.Code, w.Body.String())
	}
	if w = request("/v1/pair/redeem", `{"code":"`+encoded+`"}`); w.Code != http.StatusTooManyRequests {
		t.Fatalf("routes did not share limit: %d", w.Code)
	}
	h = (API{Backend: b}).Handler()
	b.err = store.ErrUnauthorized
	if w = request(path, body); w.Code != http.StatusUnauthorized || strings.Contains(w.Body.String(), encoded) {
		t.Fatalf("unauthorized: %d", w.Code)
	}
	b.err = errors.New("synthetic backend error")
	if w = request(path, body); w.Code != http.StatusServiceUnavailable || strings.Contains(w.Body.String(), "synthetic") {
		t.Fatalf("backend error: %d", w.Code)
	}
	for _, invalid := range []string{
		strings.Replace(body, device, "invalid", 1),
		strings.Replace(body, encoded, encoded+"=", 1),
		strings.Replace(body, `"token":"`+encoded+`"`, `"token":"short"`, 1),
	} {
		before := b.calls
		if w = request(path, invalid); w.Code != http.StatusUnauthorized || b.calls != before {
			t.Fatalf("invalid pairing inputs accepted: %d", w.Code)
		}
	}
	h = (API{Backend: &fakeBackend{}}).Handler()
	if w = request(path, body); w.Code != http.StatusServiceUnavailable || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("unsupported backend: %d", w.Code)
	}
}
