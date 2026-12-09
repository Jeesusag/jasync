package api

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"jasync/server/internal/store"
)

func TestEventTicketsExpireAreSingleUseAndBoundToVault(t *testing.T) {
	now := time.Unix(1000, 0)
	hub := newEventHub(context.Background(), "")
	hub.now = func() time.Time { return now }
	hub.capacity = 1
	ticket, err := hub.issue(vault, device, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := hub.issue(vault, device, true); err == nil {
		t.Fatal("unbounded tickets")
	}
	if _, ok := hub.consume(ticket, "10000000-0000-4000-8000-000000000002", false); ok {
		t.Fatal("cross-vault ticket accepted")
	}
	if _, ok := hub.consume(ticket, vault, false); ok {
		t.Fatal("consumed ticket replayed")
	}
	ticket, err = hub.issue(vault, device, false)
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(30 * time.Second)
	if _, ok := hub.consume(ticket, vault, false); ok {
		t.Fatal("expired ticket accepted")
	}
}

func TestEventTicketsAndNotificationsAreBoundToProtocol(t *testing.T) {
	hub := newEventHub(context.Background(), "")
	for _, folder := range []bool{false, true} {
		ticket, err := hub.issue(vault, device, folder)
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := hub.consume(ticket, vault, !folder); ok {
			t.Fatal("cross-protocol ticket accepted")
		}
		if _, ok := hub.consume(ticket, vault, folder); ok {
			t.Fatal("misused ticket replayed")
		}
	}
	legacy, stopLegacy := hub.subscribe(vault, false)
	defer stopLegacy()
	modern, stopModern := hub.subscribe(vault, true)
	defer stopModern()
	hub.publish(vault, true)
	select {
	case <-modern:
	default:
		t.Fatal("folder notification missing")
	}
	select {
	case <-legacy:
		t.Fatal("folder notification crossed protocol")
	default:
	}
	hub.publish(vault, false)
	select {
	case <-legacy:
	default:
		t.Fatal("legacy notification missing")
	}
	select {
	case <-modern:
		t.Fatal("legacy notification crossed protocol")
	default:
	}
}

func TestFolderTicketDoesNotFallBackToLegacyEligibility(t *testing.T) {
	backend := &eventTestBackend{active: true}
	handler := (API{Backend: backend}).Handler()
	r := httptest.NewRequest(http.MethodPost, "/v2/vaults/"+vault+"/ws-ticket", nil)
	r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(make([]byte, 32)))
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("unsupported folder event backend: %d", w.Code)
	}
}

type eventTestBackend struct {
	mu     sync.Mutex
	active bool
}

func (b *eventTestBackend) Authenticate(_ context.Context, v string, token []byte) (string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if v != vault || len(token) != 32 || !b.active {
		return "", store.ErrUnauthorized
	}
	return device, nil
}
func (b *eventTestBackend) DeviceActive(_ context.Context, v, d string) (bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.active && v == vault && d == device, nil
}
func (b *eventTestBackend) Apply(_ context.Context, _ store.Operation) (int64, error) { return 1, nil }
func (b *eventTestBackend) Changes(_ context.Context, _, _ string, _ int64, _ int) ([]store.Revision, error) {
	return nil, nil
}

func TestWebSocketHintsAndRevocation(t *testing.T) {
	backend := &eventTestBackend{active: true}
	server := httptest.NewServer((API{Backend: backend}).Handler())
	defer server.Close()
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	request, err := http.NewRequest("POST", server.URL+"/v1/vaults/"+vault+"/ws-ticket", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+token)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	var ticket struct {
		Ticket string `json:"ticket"`
	}
	err = json.NewDecoder(response.Body).Decode(&ticket)
	response.Body.Close()
	if err != nil || response.StatusCode != 200 || len(ticket.Ticket) != 43 {
		t.Fatalf("ticket response: %d %v", response.StatusCode, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	address := "ws" + strings.TrimPrefix(server.URL, "http") + "/v1/vaults/" + vault + "/events"
	conn, _, err := websocket.Dial(ctx, address, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	if err = wsjson.Write(ctx, conn, map[string]string{"ticket": ticket.Ticket}); err != nil {
		t.Fatal(err)
	}
	var message map[string]string
	if err = wsjson.Read(ctx, conn, &message); err != nil || message["type"] != "ready" {
		t.Fatalf("ready: %v %v", message, err)
	}
	replay, _, err := websocket.Dial(ctx, address, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err = wsjson.Write(ctx, replay, map[string]string{"ticket": ticket.Ticket}); err != nil {
		t.Fatal(err)
	}
	_, _, err = replay.Read(ctx)
	replay.CloseNow()
	if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("ticket replay not rejected: %v", err)
	}
	body := `{"operation_id":"30000000-0000-4000-8000-000000000001","file_id":"40000000-0000-4000-8000-000000000001","base_revision":"0","kind":"put","protocol_version":1,"nonce":"AAAAAAAAAAAAAAAA","ciphertext":"AAAAAAAAAAAAAAAAAAAAAA=="}`
	write, err := http.NewRequest("POST", server.URL+"/v1/vaults/"+vault+"/operations", bytes.NewBufferString(body))
	if err != nil {
		t.Fatal(err)
	}
	write.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(write)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("write status %d", res.StatusCode)
	}
	message = nil
	if err = wsjson.Read(ctx, conn, &message); err != nil || len(message) != 1 || message["type"] != "changed" {
		t.Fatalf("hint: %v %v", message, err)
	}
	backend.mu.Lock()
	backend.active = false
	backend.mu.Unlock()
	_, _, err = conn.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("revoked connection not closed: %v", err)
	}
}

func TestWebSocketOriginMustMatchConfiguredOrigin(t *testing.T) {
	backend := &eventTestBackend{active: true}
	origin := "https://allowed.example"
	server := httptest.NewServer(CORS((API{Backend: backend, AllowedOrigin: origin}).Handler(), origin))
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for _, version := range []string{"v1", "v2"} {
		address := "ws" + strings.TrimPrefix(server.URL, "http") + "/" + version + "/vaults/" + vault + "/events"
		options := &websocket.DialOptions{HTTPHeader: http.Header{"Origin": []string{"https://evil.example"}}}
		_, response, err := websocket.Dial(ctx, address, options)
		if err == nil || response == nil || response.StatusCode != http.StatusForbidden {
			t.Fatalf("untrusted %s origin accepted: %v", version, err)
		}
		options.HTTPHeader.Set("Origin", origin)
		conn, _, err := websocket.Dial(ctx, address, options)
		if err != nil {
			t.Fatalf("configured %s origin rejected: %v", version, err)
		}
		conn.CloseNow()
	}
}

func TestWebSocketAllowsOnlyExplicitMultipleOrigins(t *testing.T) {
	backend := &eventTestBackend{active: true}
	config := "app://obsidian.md,http://localhost,capacitor://localhost,https://[::1]:4321"
	server := httptest.NewServer(CORS((API{Backend: backend, AllowedOrigin: config}).Handler(), config))
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	address := "ws" + strings.TrimPrefix(server.URL, "http") + "/v1/vaults/" + vault + "/events"
	for _, origin := range []string{"app://obsidian.md", "http://localhost", "capacitor://localhost", "https://[::1]:4321"} {
		conn, _, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: http.Header{"Origin": []string{origin}}})
		if err != nil {
			t.Fatalf("origin %s rejected: %v", origin, err)
		}
		conn.CloseNow()
	}
	for _, origin := range []string{"https://localhost", "http://localhost.evil.test"} {
		_, response, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: http.Header{"Origin": []string{origin}}})
		if err == nil || response == nil || response.StatusCode != http.StatusForbidden {
			t.Fatalf("origin %s accepted", origin)
		}
	}
}

func TestMultipleOriginsCanAuthenticateWebSocket(t *testing.T) {
	backend := &eventTestBackend{active: true}
	config := "app://obsidian.md,http://localhost,capacitor://localhost"
	server := httptest.NewServer(CORS((API{Backend: backend, AllowedOrigin: config}).Handler(), config))
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	for _, origin := range []string{"app://obsidian.md", "http://localhost", "capacitor://localhost"} {
		request, err := http.NewRequestWithContext(ctx, http.MethodPost, server.URL+"/v1/vaults/"+vault+"/ws-ticket", nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Origin", origin)
		request.Header.Set("Authorization", "Bearer "+token)
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		var ticket struct {
			Ticket string `json:"ticket"`
		}
		err = json.NewDecoder(response.Body).Decode(&ticket)
		response.Body.Close()
		if err != nil || response.StatusCode != http.StatusOK || response.Header.Get("Access-Control-Allow-Origin") != origin {
			t.Fatalf("ticket %s: %d %v", origin, response.StatusCode, err)
		}
		address := "ws" + strings.TrimPrefix(server.URL, "http") + "/v1/vaults/" + vault + "/events"
		conn, _, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: http.Header{"Origin": []string{origin}}})
		if err != nil {
			t.Fatalf("connect %s: %v", origin, err)
		}
		if err = wsjson.Write(ctx, conn, map[string]string{"ticket": ticket.Ticket}); err != nil {
			conn.CloseNow()
			t.Fatal(err)
		}
		var ready map[string]string
		err = wsjson.Read(ctx, conn, &ready)
		conn.CloseNow()
		if err != nil || ready["type"] != "ready" {
			t.Fatalf("ready %s: %v %v", origin, ready, err)
		}
	}
}
