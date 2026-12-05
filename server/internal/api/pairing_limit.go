package api

import (
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"sync"
	"time"
)

type pairingWindow struct {
	started time.Time
	count   int
}

// This in-process limit is deliberately bounded. A reverse proxy must apply
// its own rate limits; untrusted forwarded headers are never used as identity.
type pairingLimiter struct {
	mu       sync.Mutex
	clients  map[string]pairingWindow
	now      func() time.Time
	window   time.Duration
	limit    int
	capacity int
}

func newPairingLimiter() *pairingLimiter {
	return &pairingLimiter{clients: make(map[string]pairingWindow), now: time.Now, window: time.Minute, limit: 5, capacity: 4096}
}

func remoteAddress(remote string) string {
	host, _, err := net.SplitHostPort(remote)
	if err != nil {
		return "unknown"
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return "unknown"
	}
	return addr.Unmap().String()
}

func (l *pairingLimiter) allow(remote string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now, address := l.now(), remoteAddress(remote)
	current, found := l.clients[address]
	if found && (now.Before(current.started) || now.Sub(current.started) >= l.window) {
		delete(l.clients, address)
		found = false
	}
	if !found {
		if len(l.clients) >= l.capacity {
			for key, entry := range l.clients {
				if now.Before(entry.started) || now.Sub(entry.started) >= l.window {
					delete(l.clients, key)
				}
			}
		}
		if len(l.clients) >= l.capacity {
			return false
		}
		current = pairingWindow{started: now}
	}
	if current.count >= l.limit {
		return false
	}
	current.count++
	l.clients[address] = current
	return true
}

// blocked checks an existing failure window without charging successful calls.
func (l *pairingLimiter) blocked(remote string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now, address := l.now(), remoteAddress(remote)
	current, found := l.clients[address]
	if found && (now.Before(current.started) || now.Sub(current.started) >= l.window) {
		delete(l.clients, address)
		found = false
	}
	if found {
		return current.count >= l.limit
	}
	if len(l.clients) >= l.capacity {
		for key, entry := range l.clients {
			if now.Before(entry.started) || now.Sub(entry.started) >= l.window {
				delete(l.clients, key)
			}
		}
	}
	return len(l.clients) >= l.capacity
}

func (l *pairingLimiter) wrap(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !l.allow(r.RemoteAddr) {
			w.Header().Set("Retry-After", strconv.Itoa(int(l.window.Seconds())))
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "too many requests", http.StatusTooManyRequests)
			return
		}
		next(w, r)
	}
}
