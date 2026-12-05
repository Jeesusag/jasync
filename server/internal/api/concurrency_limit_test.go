package api

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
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
	request := func() *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/v1/vaults/"+vault+"/recovery", nil)
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	done := make(chan struct{}, 16)
	for i := 0; i < 16; i++ {
		go func() { request(); done <- struct{}{} }()
	}
	for i := 0; i < 16; i++ {
		<-b.entered
	}
	if w := request(); w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Fatalf("authentication gate did not reject excess: %d", w.Code)
	}
	close(b.release)
	for i := 0; i < 16; i++ {
		<-done
	}
}
