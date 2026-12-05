package api

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type activeDeviceBackend interface {
	DeviceActive(context.Context, string, string) (bool, error)
}

type eventTicket struct {
	vault, device string
	expires       time.Time
}
type eventHub struct {
	mu          sync.Mutex
	tickets     map[[32]byte]eventTicket
	subscribers map[string]map[chan struct{}]struct{}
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
	return &eventHub{tickets: make(map[[32]byte]eventTicket), subscribers: make(map[string]map[chan struct{}]struct{}), now: time.Now, capacity: 4096, slots: make(chan struct{}, 32), ctx: ctx, origin: origin}
}

func (h *eventHub) issue(vault, device string) (string, error) {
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
	h.tickets[hash] = eventTicket{vault: vault, device: device, expires: now.Add(30 * time.Second)}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

func (h *eventHub) consume(value, vault string) (string, bool) {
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
	if !ok || ticket.vault != vault || !h.now().Before(ticket.expires) {
		return "", false
	}
	return ticket.device, true
}

func (h *eventHub) subscribe(vault string) (<-chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	h.mu.Lock()
	if h.subscribers[vault] == nil {
		h.subscribers[vault] = make(map[chan struct{}]struct{})
	}
	h.subscribers[vault][ch] = struct{}{}
	h.mu.Unlock()
	return ch, func() {
		h.mu.Lock()
		delete(h.subscribers[vault], ch)
		if len(h.subscribers[vault]) == 0 {
			delete(h.subscribers, vault)
		}
		h.mu.Unlock()
	}
}

func (h *eventHub) publish(vault string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subscribers[vault] {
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
	if _, ok := a.Backend.(activeDeviceBackend); !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	ticket, err := a.events.issue(r.PathValue("vault"), device)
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
	options := &websocket.AcceptOptions{}
	if a.events.origin != "" && a.events.origin != "*" {
		options.OriginPatterns = []string{a.events.origin}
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
	device, ok := a.events.consume(input.Ticket, vault)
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
	updates, unsubscribe := a.events.subscribe(vault)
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
