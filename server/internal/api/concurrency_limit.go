package api

import "net/http"

// A bounded in-process gate limits simultaneous requests in a handler group.
// It does not replace operator-configured network limits or storage quotas.
type concurrencyLimiter struct{ slots chan struct{} }

func newConcurrencyLimiter(limit int) *concurrencyLimiter {
	if limit < 1 {
		panic("invalid concurrency limit")
	}
	return &concurrencyLimiter{slots: make(chan struct{}, limit)}
}

func (l *concurrencyLimiter) wrap(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		select {
		case l.slots <- struct{}{}:
			defer func() { <-l.slots }()
			next(w, r)
		default:
			w.Header().Set("Retry-After", "1")
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "too many requests", http.StatusTooManyRequests)
		}
	}
}
