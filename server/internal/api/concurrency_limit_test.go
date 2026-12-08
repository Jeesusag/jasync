package api

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"jasync/server/internal/store"
)

func TestConcurrencyLimiterRejectsExcessAndReleasesSlot(t *testing.T) {
	limiter := newConcurrencyLimiter(1)
	entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	handler := limiter.wrap(func(w http.ResponseWriter, _ *http.Request) {
		close(entered)
		<-release
		w.WriteHeader(http.StatusNoContent)
	})
	go func() { defer close(done); handler(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil)) }()
	<-entered
	w := httptest.NewRecorder()
	handler(w, httptest.NewRequest("GET", "/", nil))
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Fatalf("excess request: %d", w.Code)
	}
	close(release)
	<-done
	called := false
	limiter.wrap(func(w http.ResponseWriter, _ *http.Request) { called = true })(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil))
	if !called {
		t.Fatal("slot was not released")
	}
}

type blockingBackend struct {
	entered chan struct{}
	release chan struct{}
}

func (b blockingBackend) Authenticate(context.Context, string, []byte) (string, error) {
	b.entered <- struct{}{}
	<-b.release
	return device, nil
}
func (blockingBackend) Apply(context.Context, store.Operation) (int64, error) { return 1, nil }
func (blockingBackend) Changes(context.Context, string, string, int64, int) ([]store.Revision, error) {
	return nil, nil
}

func TestBulkEndpointsShareLimitButHealthRemainsAvailable(t *testing.T) {
	b := blockingBackend{entered: make(chan struct{}, 4), release: make(chan struct{})}
	handler := (API{Backend: b}).Handler()
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	done := make(chan struct{}, 4)
	for i := 0; i < 4; i++ {
		go func() {
			r := httptest.NewRequest("GET", "/v1/vaults/"+vault+"/changes", nil)
			r.Header.Set("Authorization", "Bearer "+token)
			handler.ServeHTTP(httptest.NewRecorder(), r)
			done <- struct{}{}
		}()
	}
	for i := 0; i < 4; i++ {
		<-b.entered
	}
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest("POST", "/v1/vaults/"+vault+"/operations", nil))
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("bulk endpoint was not limited: %d", w.Code)
	}
	v2 := httptest.NewRecorder()
	handler.ServeHTTP(v2, httptest.NewRequest("GET", "/v2/vaults/"+vault+"/changes", nil))
	if v2.Code != http.StatusTooManyRequests {
		t.Fatalf("v2 endpoint did not share bulk limit: %d", v2.Code)
	}
	health := httptest.NewRecorder()
	handler.ServeHTTP(health, httptest.NewRequest("GET", "/healthz", nil))
	if health.Code != http.StatusNoContent {
		t.Fatalf("health unavailable: %d", health.Code)
	}
	close(b.release)
	for i := 0; i < 4; i++ {
		<-done
	}
}

func TestAuthenticationGateBoundsConcurrentDatabaseChecks(t *testing.T) {
	b := blockingBackend{entered: make(chan struct{}, 16), release: make(chan struct{})}
	handler := (API{Backend: b}).Handler()
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	request := func(method, path string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/v1/vaults/"+vault+path, nil)
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	done := make(chan struct{}, 16)
	for i := 0; i < 8; i++ {
		go func() { request("GET", "/recovery"); done <- struct{}{} }()
	}
	for i := 0; i < 4; i++ {
		go func() { request("GET", "/changes"); done <- struct{}{} }()
	}
	for i := 0; i < 4; i++ {
		go func() { request("POST", "/ws-ticket"); done <- struct{}{} }()
	}
	for i := 0; i < 16; i++ {
		<-b.entered
	}
	if w := request("POST", "/ws-ticket"); w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Fatalf("authentication gate did not reject excess: %d", w.Code)
	}
	close(b.release)
	for i := 0; i < 16; i++ {
		<-done
	}
}

type blockingCancelBackend struct {
	entered chan struct{}
	release chan struct{}
}

func (b blockingCancelBackend) Authenticate(context.Context, string, []byte) (string, error) {
	return device, nil
}
func (b blockingCancelBackend) Apply(context.Context, store.Operation) (int64, error) { return 1, nil }
func (b blockingCancelBackend) Changes(context.Context, string, string, int64, int) ([]store.Revision, error) {
	return nil, nil
}
func (b blockingCancelBackend) CancelOperation(ctx context.Context, _, _, _ string) error {
	b.entered <- struct{}{}
	select {
	case <-b.release:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func TestCancellationConcurrencyBoundDoesNotBlockRevisionRequests(t *testing.T) {
	b := blockingCancelBackend{entered: make(chan struct{}, 4), release: make(chan struct{})}
	var release sync.Once
	defer release.Do(func() { close(b.release) })
	handler := (API{Backend: b}).Handler()
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	request := func(method, path string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, nil)
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	path := "/v1/vaults/" + vault + "/operations/30000000-0000-4000-8000-000000000001/cancel"
	done := make(chan int, 4)
	for i := 0; i < 4; i++ {
		go func() { done <- request("POST", path).Code }()
	}
	for i := 0; i < 4; i++ {
		<-b.entered
	}
	limited := request("POST", path)
	if limited.Code != http.StatusTooManyRequests || limited.Header().Get("Retry-After") == "" || limited.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("cancellation not bounded: %d", limited.Code)
	}
	if response := request("GET", "/v1/vaults/"+vault+"/changes"); response.Code != http.StatusOK {
		t.Fatalf("revision requests blocked by cancellation traffic: %d", response.Code)
	}
	if response := request("GET", "/healthz"); response.Code != http.StatusNoContent {
		t.Fatalf("health blocked by cancellation traffic: %d", response.Code)
	}
	release.Do(func() { close(b.release) })
	for i := 0; i < 4; i++ {
		if code := <-done; code != http.StatusNoContent {
			t.Fatalf("cancellation failed: %d", code)
		}
	}
	if response := request("POST", path); response.Code != http.StatusNoContent {
		t.Fatalf("cancellation slot not released: %d", response.Code)
	}
}

type blockingRecoveryBackend struct{ blockingCancelBackend }

func (b blockingRecoveryBackend) GetRecovery(ctx context.Context, _, _ string) (store.RecoveryEnvelope, error) {
	b.entered <- struct{}{}
	select {
	case <-b.release:
		return store.RecoveryEnvelope{Version: 1, KDF: store.RecoveryKDF}, nil
	case <-ctx.Done():
		return store.RecoveryEnvelope{}, ctx.Err()
	}
}
func (b blockingRecoveryBackend) SetRecovery(context.Context, string, string, store.RecoveryEnvelope) error {
	return nil
}

func TestRecoveryConcurrencyBoundIsSharedAndIndependent(t *testing.T) {
	b := blockingRecoveryBackend{blockingCancelBackend{entered: make(chan struct{}, 8), release: make(chan struct{})}}
	var release sync.Once
	defer release.Do(func() { close(b.release) })
	handler := (API{Backend: b}).Handler()
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	request := func(method, path string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, nil)
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	path := "/v1/vaults/" + vault + "/recovery"
	done := make(chan int, 8)
	for i := 0; i < 8; i++ {
		go func() { done <- request("GET", path).Code }()
	}
	for i := 0; i < 8; i++ {
		<-b.entered
	}
	for _, method := range []string{"GET", "PUT"} {
		response := request(method, path)
		if response.Code != http.StatusTooManyRequests || response.Header().Get("Retry-After") == "" || response.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s recovery was not bounded: %d", method, response.Code)
		}
	}
	if response := request("GET", "/v1/vaults/"+vault+"/changes"); response.Code != http.StatusOK {
		t.Fatalf("revision requests blocked by recovery traffic: %d", response.Code)
	}
	if response := request("GET", "/healthz"); response.Code != http.StatusNoContent {
		t.Fatalf("health blocked by recovery traffic: %d", response.Code)
	}
	release.Do(func() { close(b.release) })
	for i := 0; i < 8; i++ {
		if code := <-done; code != http.StatusOK {
			t.Fatalf("recovery failed: %d", code)
		}
	}
	if response := request("GET", path); response.Code != http.StatusOK {
		t.Fatalf("recovery slot not released: %d", response.Code)
	}
}
