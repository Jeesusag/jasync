package api

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"net/http/httptest"
	"os"
	"os/exec"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"jasync/server/internal/store"
)

func TestTypeScriptClientWithPostgres(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL and Node 24")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	schema, err := os.ReadFile("../../migrations/001_initial.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, string(schema)); err != nil {
		t.Fatal(err)
	}
	vault := "51000000-0000-4000-8000-000000000001"
	device := "52000000-0000-4000-8000-000000000001"
	token := make([]byte, 32)
	if _, err = rand.Read(token); err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256(token)
	if _, err = conn.Exec(ctx, `INSERT INTO vaults(id) VALUES($1)`, vault); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES($1,$2,$3)`, device, vault, hash[:]); err != nil {
		t.Fatal(err)
	}
	code, err := (store.Store{DB: conn}).IssuePairing(ctx, vault, device)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer((API{Backend: store.Store{DB: conn}}).Handler())
	defer server.Close()
	cmd := exec.CommandContext(ctx, "node", "../../../plugin/tests/live-client.mjs")
	cmd.Env = append(os.Environ(), "JASYNC_LIVE_VAULT="+vault, "JASYNC_LIVE_TOKEN="+base64.RawURLEncoding.EncodeToString(token), "JASYNC_LIVE_CODE="+base64.RawURLEncoding.EncodeToString(code), "JASYNC_LIVE_URL="+server.URL)
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("synthetic client failed: %v\n%s", err, output)
	}
	var count int
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM revisions WHERE vault_id=$1`, vault).Scan(&count); err != nil || count != 14 {
		t.Fatalf("expected fourteen revisions including preserved offline conflicts; count=%d err=%v", count, err)
	}
}
