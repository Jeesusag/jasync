package api

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http/httptest"
	"os"
	"os/exec"
	"regexp"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/internal/store"
	"jasync/server/migrations"
)

func TestTwoTypeScriptVaultsWithPostgres(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL and Node 24")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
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
	fixtures := make([]map[string]string, 2)
	for i, vault := range []string{"a1100000-0000-4000-8000-000000000001", "a1100000-0000-4000-8000-000000000002"} {
		device := []string{"a1200000-0000-4000-8000-000000000001", "a1200000-0000-4000-8000-000000000002"}[i]
		token := make([]byte, 32)
		if _, err = rand.Read(token); err != nil {
			t.Fatal(err)
		}
		if err = db.Bootstrap(ctx, vault, device, token); err != nil {
			t.Fatal(err)
		}
		code, err := db.IssuePairing(ctx, vault, device)
		if err != nil {
			t.Fatal(err)
		}
		fixtures[i] = map[string]string{"vault": vault, "device": device, "token": base64.RawURLEncoding.EncodeToString(token), "code": base64.RawURLEncoding.EncodeToString(code)}
		clear(token)
		clear(code)
	}
	server := httptest.NewServer((API{Backend: db}).Handler())
	defer server.Close()
	payload, err := json.Marshal(fixtures)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, "node", "../../../plugin/tests/live-multi-vault.mjs")
	cmd.Env = append(os.Environ(), "JASYNC_MULTI_URL="+server.URL, "JASYNC_MULTI_FIXTURES="+string(payload))
	// Do not print child output: credentials and recovery codes are synthetic
	// but must not enter test logs if an assertion unexpectedly renders them.
	var diagnostics bytes.Buffer
	cmd.Stderr = &diagnostics
	if err = cmd.Run(); err != nil {
		stage := regexp.MustCompile(`JASYNC_SAFE_STAGE:[a-z-]+ REASON:[0-9]+`).FindString(diagnostics.String())
		t.Fatalf("synthetic multi-vault client failed: %v; %s", err, stage)
	}
	for _, item := range fixtures {
		var count int
		if err = pool.QueryRow(ctx, `SELECT count(*) FROM devices WHERE vault_id=$1 AND revoked_at IS NULL`, item["vault"]).Scan(&count); err != nil || count != 2 {
			t.Fatalf("device count %d: %v", count, err)
		}
	}
	if err = db.Revoke(ctx, fixtures[0]["vault"], fixtures[0]["device"]); err != nil {
		t.Fatal(err)
	}
	for i, item := range fixtures {
		token, err := base64.RawURLEncoding.DecodeString(item["token"])
		if err != nil {
			t.Fatal(err)
		}
		_, authErr := db.Authenticate(ctx, item["vault"], token)
		clear(token)
		if (i == 0 && authErr != store.ErrUnauthorized) || (i == 1 && authErr != nil) {
			t.Fatalf("revocation isolation: %v", authErr)
		}
	}
}

func TestTypeScriptDivergentHistoriesWithPostgres(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL and Node 24")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	control, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer control.Close()
	vault, device := "da000000-0000-4000-8000-000000000001", "da000000-0000-4000-8000-000000000002"
	token := make([]byte, 32)
	if _, err = rand.Read(token); err != nil {
		t.Fatal(err)
	}
	servers := make([]*httptest.Server, 0, 2)
	for i := 0; i < 2; i++ {
		random := make([]byte, 8)
		if _, err = rand.Read(random); err != nil {
			t.Fatal(err)
		}
		schema := "jasync_divergence_" + hex.EncodeToString(random)
		quoted := pgx.Identifier{schema}.Sanitize()
		if _, err = control.Exec(ctx, "CREATE SCHEMA "+quoted); err != nil {
			t.Fatal(err)
		}
		defer func() {
			if _, e := control.Exec(context.Background(), "DROP SCHEMA "+quoted+" CASCADE"); e != nil {
				t.Errorf("remove isolated schema: %v", e)
			}
		}()
		config, e := pgxpool.ParseConfig(url)
		if e != nil {
			t.Fatal(e)
		}
		config.ConnConfig.RuntimeParams["search_path"] = schema
		pool, e := pgxpool.NewWithConfig(ctx, config)
		if e != nil {
			t.Fatal(e)
		}
		defer pool.Close()
		if e = migrations.Apply(ctx, pool); e != nil {
			t.Fatal(e)
		}
		s := store.Store{DB: pool}
		if e = s.Bootstrap(ctx, vault, device, token); e != nil {
			t.Fatal(e)
		}
		server := httptest.NewServer((API{Backend: s}).Handler())
		defer server.Close()
		servers = append(servers, server)
	}
	cmd := exec.CommandContext(ctx, "node", "../../../plugin/tests/live-divergent-history.mjs")
	cmd.Env = append(os.Environ(), "JASYNC_LIVE_VAULT="+vault, "JASYNC_LIVE_DEVICE="+device, "JASYNC_LIVE_TOKEN="+base64.RawURLEncoding.EncodeToString(token), "JASYNC_LIVE_URL="+servers[0].URL, "JASYNC_ALTERNATE_URL="+servers[1].URL)
	if output, e := cmd.CombinedOutput(); e != nil {
		t.Fatalf("divergent synthetic histories failed: %v\n%s", e, output)
	}
}

func TestTypeScriptV2EnvelopeWithPostgres(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL and Node 24")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err = migrations.Apply(ctx, pool); err != nil {
		t.Fatal(err)
	}
	vault, device := "ea000000-0000-4000-8000-000000000001", "ea000000-0000-4000-8000-000000000002"
	token := make([]byte, 32)
	if _, err = rand.Read(token); err != nil {
		t.Fatal(err)
	}
	s := store.Store{DB: pool}
	if err = s.Bootstrap(ctx, vault, device, token); err != nil {
		t.Fatal(err)
	}
	if err = s.SetFolderCapability(ctx, vault, device, true); err != nil {
		t.Fatal(err)
	}
	device2 := "ea000000-0000-4000-8000-000000000003"
	token2 := make([]byte, 32)
	if _, err = rand.Read(token2); err != nil {
		t.Fatal(err)
	}
	tokenHash := sha256.Sum256(token2)
	if _, err = pool.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES($1,$2,$3)`, device2, vault, tokenHash[:]); err != nil {
		t.Fatal(err)
	}
	if err = s.SetFolderCapability(ctx, vault, device2, true); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, vault); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer((API{Backend: s}).Handler())
	defer server.Close()
	cmd := exec.CommandContext(ctx, "node", "../../../plugin/tests/live-envelope-v2.mjs")
	cmd.Env = append(os.Environ(), "JASYNC_LIVE_VAULT="+vault, "JASYNC_LIVE_DEVICE="+device, "JASYNC_LIVE_TOKEN="+base64.RawURLEncoding.EncodeToString(token), "JASYNC_LIVE_DEVICE_2="+device2, "JASYNC_LIVE_TOKEN_2="+base64.RawURLEncoding.EncodeToString(token2), "JASYNC_LIVE_URL="+server.URL)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("synthetic v2 envelope interoperability failed: %v\n%s", err, output)
	}
}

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
	if err = migrations.Apply(ctx, conn); err != nil {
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
	cancelCode, err := (store.Store{DB: conn}).IssuePairing(ctx, vault, device)
	if err != nil {
		t.Fatal(err)
	}
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	server := httptest.NewServer((API{Backend: store.Store{DB: pool}}).Handler())
	defer server.Close()
	cmd := exec.CommandContext(ctx, "node", "../../../plugin/tests/live-client.mjs")
	cmd.Env = append(os.Environ(), "JASYNC_LIVE_VAULT="+vault, "JASYNC_LIVE_TOKEN="+base64.RawURLEncoding.EncodeToString(token), "JASYNC_LIVE_CODE="+base64.RawURLEncoding.EncodeToString(code), "JASYNC_LIVE_CANCEL_CODE="+base64.RawURLEncoding.EncodeToString(cancelCode), "JASYNC_LIVE_URL="+server.URL)
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("synthetic client failed: %v\n%s", err, output)
	}
	cancelHash := sha256.Sum256(cancelCode)
	var cancelled bool
	if err = conn.QueryRow(ctx, `SELECT cancellation_hash IS NOT NULL AND consumed_at IS NOT NULL AND redeemed_device_id IS NULL FROM pairing_codes WHERE code_hash=$1`, cancelHash[:]).Scan(&cancelled); err != nil || !cancelled {
		t.Fatalf("cancellation receipt: %v", err)
	}
	var count int
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM revisions WHERE vault_id=$1`, vault).Scan(&count); err != nil || count < 18 {
		t.Fatalf("expected original revisions plus path operations; count=%d err=%v", count, err)
	}
	var deletes int
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM revisions WHERE vault_id=$1 AND kind='delete'`, vault).Scan(&deletes); err != nil || deletes < 1 {
		t.Fatalf("expected authenticated path deletion: %d %v", deletes, err)
	}
}

func TestKeySessionRecoveryWithPostgres(t *testing.T) {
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
	if err = migrations.Apply(ctx, conn); err != nil {
		t.Fatal(err)
	}
	vault, device := "81000000-0000-4000-8000-000000000001", "82000000-0000-4000-8000-000000000001"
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
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	server := httptest.NewServer((API{Backend: store.Store{DB: pool}}).Handler())
	defer server.Close()
	cmd := exec.CommandContext(ctx, "node", "../../../plugin/tests/live-key-session.mjs")
	cmd.Env = append(os.Environ(), "JASYNC_LIVE_VAULT="+vault, "JASYNC_LIVE_TOKEN="+base64.RawURLEncoding.EncodeToString(token), "JASYNC_LIVE_URL="+server.URL)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("synthetic key recovery failed: %v\n%s", err, output)
	}
	var count int
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM vault_recovery_envelopes WHERE vault_id=$1`, vault).Scan(&count); err != nil || count != 1 {
		t.Fatalf("expected one recovery envelope, count=%d err=%v", count, err)
	}
}

func TestInitialCollisionReconciliationWithPostgres(t *testing.T) {
	t.Run("markdown", func(t *testing.T) { testInitialCollisionReconciliation(t, false) })
	t.Run("attachment", func(t *testing.T) { testInitialCollisionReconciliation(t, true) })
}

func testInitialCollisionReconciliation(t *testing.T, binary bool) {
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
	if err = migrations.Apply(ctx, conn); err != nil {
		t.Fatal(err)
	}
	vault := "71000000-0000-4000-8000-000000000001"
	devices := []string{"72000000-0000-4000-8000-000000000001", "72000000-0000-4000-8000-000000000002", "72000000-0000-4000-8000-000000000003"}
	if binary {
		vault = "71000000-0000-4000-8000-000000000002"
		devices = []string{"72000000-0000-4000-8000-000000000004", "72000000-0000-4000-8000-000000000005", "72000000-0000-4000-8000-000000000006"}
	}
	tokens := make([]string, len(devices))
	if _, err = conn.Exec(ctx, `INSERT INTO vaults(id) VALUES($1)`, vault); err != nil {
		t.Fatal(err)
	}
	for i, device := range devices {
		token := make([]byte, 32)
		if _, err = rand.Read(token); err != nil {
			t.Fatal(err)
		}
		hash := sha256.Sum256(token)
		if _, err = conn.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES($1,$2,$3)`, device, vault, hash[:]); err != nil {
			t.Fatal(err)
		}
		tokens[i] = base64.RawURLEncoding.EncodeToString(token)
	}
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	server := httptest.NewServer((API{Backend: store.Store{DB: pool}}).Handler())
	defer server.Close()
	cmd := exec.CommandContext(ctx, "node", "../../../plugin/tests/live-initial-collision.mjs")
	cmd.Env = append(os.Environ(), "JASYNC_LIVE_VAULT="+vault, "JASYNC_LIVE_DEVICE="+devices[0], "JASYNC_LIVE_TOKEN="+tokens[0], "JASYNC_LIVE_DEVICE_2="+devices[1], "JASYNC_LIVE_TOKEN_2="+tokens[1], "JASYNC_LIVE_DEVICE_3="+devices[2], "JASYNC_LIVE_TOKEN_3="+tokens[2], "JASYNC_LIVE_URL="+server.URL)
	if binary {
		cmd.Env = append(cmd.Env, "JASYNC_LIVE_BINARY=1")
	}
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("synthetic collision client failed: %v\n%s", err, output)
	}
}
