package api

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/internal/store"
	"jasync/server/migrations"
)

// Exercise active streams through the real HTTP API and isolated PostgreSQL.
// These synthetic vaults are not a substitute for physical device testing.
func TestTwoVaultEventIsolationPostgres(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err = migrations.Apply(ctx, pool); err != nil {
		t.Fatal(err)
	}
	db := store.Store{DB: pool}
	vaults := []string{"4b71a101-0000-4000-8000-000000000001", "4b71a101-0000-4000-8000-000000000002"}
	devices := []string{"4b71a102-0000-4000-8000-000000000001", "4b71a102-0000-4000-8000-000000000002"}
	tokens := [][]byte{bytes.Repeat([]byte{0x79}, 32), bytes.Repeat([]byte{0x7a}, 32)}
	for i := range vaults {
		if err = db.Bootstrap(ctx, vaults[i], devices[i], tokens[i]); err != nil {
			t.Fatal(err)
		}
	}
	server := httptest.NewServer((API{Backend: db}).Handler())
	defer server.Close()
	type event struct {
		value map[string]string
		err   error
	}
	streams := make([]chan event, 2)
	for i := range vaults {
		request, err := http.NewRequestWithContext(ctx, http.MethodPost, server.URL+"/v1/vaults/"+vaults[i]+"/ws-ticket", nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(tokens[i]))
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		var body struct {
			Ticket string `json:"ticket"`
		}
		if response.StatusCode != http.StatusOK {
			response.Body.Close()
			t.Fatalf("ticket status: %d", response.StatusCode)
		}
		err = json.NewDecoder(response.Body).Decode(&body)
		response.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/v1/vaults/"+vaults[i]+"/events", nil)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.CloseNow()
		if err = wsjson.Write(ctx, conn, map[string]string{"ticket": body.Ticket}); err != nil {
			t.Fatal(err)
		}
		var ready map[string]string
		if err = wsjson.Read(ctx, conn, &ready); err != nil || ready["type"] != "ready" || len(ready) != 1 {
			t.Fatalf("stream ready: %v", err)
		}
		streams[i] = make(chan event, 8)
		ch := streams[i]
		go func() {
			for {
				var value map[string]string
				err := wsjson.Read(ctx, conn, &value)
				select {
				case ch <- event{value, err}:
				case <-ctx.Done():
					return
				}
				if err != nil {
					return
				}
			}
		}()
	}
	write := func(i, number int) {
		t.Helper()
		body := fmt.Sprintf(`{"operation_id":"4b71a103-0000-4000-8000-%012d","file_id":"4b71a104-0000-4000-8000-%012d","base_revision":"0","kind":"put","protocol_version":1,"nonce":"AAAAAAAAAAAAAAAA","ciphertext":"AAAAAAAAAAAAAAAAAAAAAA=="}`, i*10+number, i*10+number)
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, server.URL+"/v1/vaults/"+vaults[i]+"/operations", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(tokens[i]))
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusOK {
			t.Fatalf("write status: %d", res.StatusCode)
		}
	}
	changed := func(i int) {
		t.Helper()
		select {
		case e := <-streams[i]:
			if e.err != nil || len(e.value) != 1 || e.value["type"] != "changed" {
				t.Fatalf("stream %d change: %v", i, e.err)
			}
		case <-ctx.Done():
			t.Fatalf("stream %d did not receive change", i)
		}
	}
	quiet := func(i int) {
		t.Helper()
		select {
		case e := <-streams[i]:
			t.Fatalf("unexpected event on stream %d: %v", i, e.err)
		case <-time.After(250 * time.Millisecond):
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	write(0, 1)
	changed(0)
	quiet(1)
	write(1, 1)
	changed(1)
	quiet(0)
	if err = db.Revoke(ctx, vaults[0], devices[0]); err != nil {
		t.Fatal(err)
	}
	write(1, 2)
	changed(1)
	select {
	case e := <-streams[0]:
		if websocket.CloseStatus(e.err) != websocket.StatusPolicyViolation {
			t.Fatalf("revoked stream: %v", e.err)
		}
	case <-ctx.Done():
		t.Fatal("revoked stream remained open")
	}
	write(1, 3)
	changed(1)
}
