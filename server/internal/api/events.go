package api

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type activeDeviceBackend interface {
	DeviceActive(context.Context, string, string) (bool, error)
}

type eventTicket struct {
	vault, device string
	folder        bool
	expires       time.Time
}
type eventScope struct {
	vault  string
	folder bool
}
type eventHub struct {
	mu          sync.Mutex
	tickets     map[[32]byte]eventTicket
	subscribers map[eventScope]map[chan struct{}]struct{}
	now         func() time.Time
	capacity    int
	slots       chan struct{}
	ctx         context.Context
	origin      string
}

func newEventHub(ctx context.Context, origin string) *eventHub {
	if ctx == nil {
		ctx = context.Background()
	}
	return &eventHub{tickets: make(map[[32]byte]eventTicket), subscribers: make(map[eventScope]map[chan struct{}]struct{}), now: time.Now, capacity: 4096, slots: make(chan struct{}, 32), ctx: ctx, origin: origin}
}

func (h *eventHub) issue(vault, device string, folder bool) (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	defer clear(raw)
	hash := sha256.Sum256(raw)
	h.mu.Lock()
	defer h.mu.Unlock()
	now := h.now()
	for key, ticket := range h.tickets {
		if !now.Before(ticket.expires) {
			delete(h.tickets, key)
		}
	}
	if len(h.tickets) >= h.capacity {
		return "", errors.New("ticket capacity reached")
	}
	if _, exists := h.tickets[hash]; exists {
		return "", errors.New("ticket collision")
	}
	h.tickets[hash] = eventTicket{vault: vault, device: device, folder: folder, expires: now.Add(30 * time.Second)}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

func (h *eventHub) consume(value, vault string, folder bool) (string, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil || len(raw) != 32 || base64.RawURLEncoding.EncodeToString(raw) != value {
		return "", false
	}
	defer clear(raw)
	hash := sha256.Sum256(raw)
	h.mu.Lock()
	defer h.mu.Unlock()
	ticket, ok := h.tickets[hash]
	delete(h.tickets, hash)
	if !ok || ticket.vault != vault || ticket.folder != folder || !h.now().Before(ticket.expires) {
		return "", false
	}
	return ticket.device, true
}

func (h *eventHub) subscribe(vault string, folder bool) (<-chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	scope := eventScope{vault: vault, folder: folder}
	h.mu.Lock()
	if h.subscribers[scope] == nil {
		h.subscribers[scope] = make(map[chan struct{}]struct{})
	}
	h.subscribers[scope][ch] = struct{}{}
	h.mu.Unlock()
	return ch, func() {
		h.mu.Lock()
		delete(h.subscribers[scope], ch)
		if len(h.subscribers[scope]) == 0 {
			delete(h.subscribers, scope)
		}
		h.mu.Unlock()
	}
}

func (h *eventHub) publish(vault string, folder bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subscribers[eventScope{vault: vault, folder: folder}] {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

func (a API) issueEventTicket(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	backend, ok := a.Backend.(activeDeviceBackend)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	active, err := backend.DeviceActive(r.Context(), r.PathValue("vault"), device)
	if err != nil {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	if !active {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	ticket, err := a.events.issue(r.PathValue("vault"), device, a.folderProtocol)
	if err != nil {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(struct {
		Ticket string `json:"ticket"`
	}{ticket})
}

func (a API) eventStream(w http.ResponseWriter, r *http.Request) {
	vault := r.PathValue("vault")
	if !uuidPattern.MatchString(vault) {
		http.Error(w, "invalid vault", http.StatusBadRequest)
		return
	}
	backend, ok := a.Backend.(activeDeviceBackend)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	select {
	case a.events.slots <- struct{}{}:
		defer func() { <-a.events.slots }()
	default:
		http.Error(w, "too many requests", http.StatusTooManyRequests)
		return
	}
	origins, err := ParseAllowedOrigins(a.events.origin)
	if err != nil || (r.Header.Get("Origin") != "" && !matchesOrigin(origins, r.Header.Get("Origin"))) {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	options := &websocket.AcceptOptions{}
	for _, origin := range origins {
		// The library uses path.Match patterns. Escape metacharacters so an
		// explicitly allowed IPv6 address never becomes a pattern.
		escaped := strings.NewReplacer(`\`, `\\`, `[`, `\[`, `]`, `\]`, `*`, `\*`, `?`, `\?`).Replace(origin)
		options.OriginPatterns = append(options.OriginPatterns, escaped)
	}
	conn, err := websocket.Accept(w, r, options)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(256)
	readCtx, cancel := context.WithTimeout(a.events.ctx, 5*time.Second)
	typ, data, err := conn.Read(readCtx)
	cancel()
	if err != nil || typ != websocket.MessageText {
		_ = conn.Close(websocket.StatusPolicyViolation, "authentication required")
		return
	}
	var input struct {
		Ticket string `json:"ticket"`
	}
	if err = json.Unmarshal(data, &input); err != nil {
		_ = conn.Close(websocket.StatusPolicyViolation, "authentication required")
		return
	}
	device, ok := a.events.consume(input.Ticket, vault, a.folderProtocol)
	if !ok {
		_ = conn.Close(websocket.StatusPolicyViolation, "authentication failed")
		return
	}
	ctx, stop := context.WithTimeout(a.events.ctx, 10*time.Minute)
	defer stop()
	active := func() bool {
		probe, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		valid, err := backend.DeviceActive(probe, vault, device)
		return err == nil && valid
	}
	if !active() {
		_ = conn.Close(websocket.StatusPolicyViolation, "device unavailable")
		return
	}
	updates, unsubscribe := a.events.subscribe(vault, a.folderProtocol)
	defer unsubscribe()
	ctx = conn.CloseRead(ctx)
	write := func(value string) bool {
		deadline, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		return conn.Write(deadline, websocket.MessageText, []byte(value)) == nil
	}
	if !write(`{"type":"ready"}`) {
		return
	}
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if !active() {
				_ = conn.Close(websocket.StatusPolicyViolation, "device unavailable")
				return
			}
		case <-updates:
			if !active() {
				_ = conn.Close(websocket.StatusPolicyViolation, "device unavailable")
				return
			}
			if !write(`{"type":"changed"}`) {
				return
			}
		}
	}
}
