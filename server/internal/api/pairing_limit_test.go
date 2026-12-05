package api

import (
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestPairingLimitBoundsAndExpires(t *testing.T) {
	now := time.Unix(1000, 0)
	l := newPairingLimiter()
	l.now = func() time.Time { return now }
	l.limit, l.capacity = 2, 2
	if !l.allow("192.0.2.1:123") || !l.allow("192.0.2.1:456") || l.allow("192.0.2.1:789") {
		t.Fatal("per-address limit not enforced")
	}
	if !l.allow("[2001:db8::1]:123") || l.allow("192.0.2.2:123") {
		t.Fatal("bounded capacity not enforced")
	}
	now = now.Add(time.Minute)
	if !l.allow("192.0.2.2:123") || !l.allow("192.0.2.1:123") {
		t.Fatal("expired windows not released")
	}
}

func TestFailureWindowExpiresAndBoundsNewAddresses(t *testing.T) {
	now := time.Unix(1000, 0)
	l := newPairingLimiter()
	l.now = func() time.Time { return now }
	l.limit, l.capacity = 2, 1
	if l.blocked("192.0.2.1:1") || !l.allow("192.0.2.1:1") || !l.allow("192.0.2.1:1") || !l.blocked("192.0.2.1:1") {
		t.Fatal("failure window not enforced")
	}
	if !l.blocked("192.0.2.2:1") {
		t.Fatal("capacity limit not enforced")
	}
	now = now.Add(time.Minute)
	if l.blocked("192.0.2.2:1") || !l.allow("192.0.2.2:1") {
		t.Fatal("expired failure window did not release capacity")
	}
}

func TestPairingLimitConcurrentAndIgnoresForwardedHeaders(t *testing.T) {
	l := newPairingLimiter()
	var allowed atomic.Int32
	var group sync.WaitGroup
	h := l.wrap(func(http.ResponseWriter, *http.Request) { allowed.Add(1) })
	for i := 0; i < 40; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			r := httptest.NewRequest("POST", "/v1/pair/redeem", nil)
			r.RemoteAddr = "192.0.2.1:1234"
			r.Header.Set("X-Forwarded-For", "198.51.100.1")
			w := httptest.NewRecorder()
			h(w, r)
			if w.Code == http.StatusTooManyRequests && w.Header().Get("Retry-After") == "" {
				t.Error("missing retry indication")
			}
		}()
	}
	group.Wait()
	if allowed.Load() != 5 {
		t.Fatalf("allowed %d pairing attempts, expected 5", allowed.Load())
	}
}
