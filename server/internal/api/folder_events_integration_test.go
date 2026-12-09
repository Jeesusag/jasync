package api

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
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

func TestFolderEventsWithPostgres(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err = migrations.Apply(ctx, pool); err != nil {
		t.Fatal(err)
	}
	vault, device := "e8000000-0000-4000-8000-000000000016", "e9000000-0000-4000-8000-000000000046"
	token := make([]byte, 32)
	token[0], token[1] = 107, 0xfa
	s := store.Store{DB: pool}
	if err = s.Bootstrap(ctx, vault, device, token); err != nil {
		t.Fatal(err)
	}
	if err = s.SetFolderCapability(ctx, vault, device, true); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer((API{Backend: s}).Handler())
	defer server.Close()
	auth := "Bearer " + base64.RawURLEncoding.EncodeToString(token)
	issue := func(version string) (int, string) {
		t.Helper()
		r, err := http.NewRequestWithContext(ctx, http.MethodPost, server.URL+"/"+version+"/vaults/"+vault+"/ws-ticket", nil)
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("Authorization", auth)
		response, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		var body struct {
			Ticket string `json:"ticket"`
		}
		if response.StatusCode == http.StatusOK {
			if err = json.NewDecoder(response.Body).Decode(&body); err != nil {
				t.Fatal(err)
			}
		}
		return response.StatusCode, body.Ticket
	}
	if status, _ := issue("v2"); status != http.StatusUnauthorized {
		t.Fatalf("v2 ticket before activation: %d", status)
	}
	if _, err = pool.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, vault); err != nil {
		t.Fatal(err)
	}
	if status, _ := issue("v1"); status != http.StatusUnauthorized {
		t.Fatalf("legacy ticket after activation: %d", status)
	}
	status, ticket := issue("v2")
	if status != http.StatusOK {
		t.Fatalf("v2 ticket: %d", status)
	}
	address := "ws" + strings.TrimPrefix(server.URL, "http") + "/v2/vaults/" + vault + "/events"
	conn, _, err := websocket.Dial(ctx, address, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	if err = wsjson.Write(ctx, conn, map[string]string{"ticket": ticket}); err != nil {
		t.Fatal(err)
	}
	var message map[string]string
	if err = wsjson.Read(ctx, conn, &message); err != nil || message["type"] != "ready" {
		t.Fatalf("v2 ready: %v", err)
	}
	body := `{"operation_id":"e9000000-0000-4000-8000-000000000047","file_id":"e9000000-0000-4000-8000-000000000048","base_revision":"0","kind":"put","protocol_version":2,"payload_format":4,"nonce":"AAAAAAAAAAAAAAAA","ciphertext":"AAAAAAAAAAAAAAAAAAAAAA=="}`
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, server.URL+"/v2/vaults/"+vault+"/operations", bytes.NewBufferString(body))
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Authorization", auth)
	r.Header.Set("Jasync-If-Vault-Cursor", "0")
	response, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("v2 write: %d", response.StatusCode)
	}
	message = nil
	if err = wsjson.Read(ctx, conn, &message); err != nil || message["type"] != "changed" || len(message) != 1 {
		t.Fatalf("v2 notification: %v", err)
	}
	if err = s.Revoke(ctx, vault, device); err != nil {
		t.Fatal(err)
	}
	_, _, err = conn.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("revoked v2 stream: %v", err)
	}
}
