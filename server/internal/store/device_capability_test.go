package store

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/migrations"
)

func TestDeviceFolderCapabilityInventory(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err = migrations.Apply(ctx, pool); err != nil {
		t.Fatal(err)
	}
	vault, first := "c1000000-0000-4000-8000-000000000001", "c2000000-0000-4000-8000-000000000001"
	token := make([]byte, 32)
	token[0] = 82
	s := Store{DB: pool}
	if err = s.Bootstrap(ctx, vault, first, token); err != nil {
		t.Fatal(err)
	}
	code, err := s.IssuePairing(ctx, vault, first)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(code)
	second, err := s.RedeemPairing(ctx, code)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(second.Token)
	items, err := s.FolderCapabilities(ctx, vault, first)
	if err != nil || len(items) != 2 {
		t.Fatalf("initial inventory: %d %v", len(items), err)
	}
	for _, item := range items {
		if item.FolderV4 != nil {
			t.Fatal("new device support must be unknown")
		}
	}
	if value, err := s.OwnFolderCapability(ctx, vault, first); err != nil || value != nil {
		t.Fatalf("unknown readback: %v", err)
	}
	if err = s.SetFolderCapability(ctx, vault, first, true); err != nil {
		t.Fatal(err)
	}
	if value, err := s.OwnFolderCapability(ctx, vault, first); err != nil || value == nil || !*value {
		t.Fatalf("declared readback: %v", err)
	}
	if err = s.SetFolderCapability(ctx, vault, second.DeviceID, false); err != nil {
		t.Fatal(err)
	}
	items, err = s.FolderCapabilities(ctx, vault, first)
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]*bool{}
	for _, item := range items {
		seen[item.DeviceID] = item.FolderV4
	}
	if seen[first] == nil || !*seen[first] || seen[second.DeviceID] == nil || *seen[second.DeviceID] {
		t.Fatal("declarations did not preserve true and false")
	}
	if err = s.Revoke(ctx, vault, second.DeviceID); err != nil {
		t.Fatal(err)
	}
	if err = s.SetFolderCapability(ctx, vault, second.DeviceID, true); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked declaration: %v", err)
	}
	if _, err = s.FolderCapabilities(ctx, vault, second.DeviceID); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked inventory: %v", err)
	}
	if _, err = s.OwnFolderCapability(ctx, vault, second.DeviceID); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked readback: %v", err)
	}
	items, err = s.FolderCapabilities(ctx, vault, first)
	if err != nil || len(items) != 1 || items[0].DeviceID != first {
		t.Fatalf("active inventory: %v", err)
	}
	// A truncated inventory must never look complete to a future caller.
	_, err = pool.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) SELECT md5('cap-id-'||n)::uuid,$1,decode(md5('cap-token-a-'||n)||md5('cap-token-b-'||n),'hex') FROM generate_series(1,1000) n`, vault)
	if err != nil {
		t.Fatal(err)
	}
	items, err = s.FolderCapabilities(ctx, vault, first)
	if err == nil || items != nil {
		t.Fatal("oversized inventory was returned as complete")
	}
}

func TestCapabilityDeclarationHoldsGuardThroughCommit(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err = migrations.Apply(ctx, pool); err != nil {
		t.Fatal(err)
	}
	vault, device := "e8000000-0000-4000-8000-000000000009", "e9000000-0000-4000-8000-000000000023"
	token := make([]byte, 32)
	token[0], token[1] = 95, 0xfa
	if err = (Store{DB: pool}).Bootstrap(ctx, vault, device, token); err != nil {
		t.Fatal(err)
	}
	gate := gatedCommitDB{pool: pool, ready: make(chan struct{}), release: make(chan struct{})}
	released := false
	defer func() {
		if !released {
			close(gate.release)
		}
	}()
	result := make(chan error, 1)
	go func() { result <- (Store{DB: gate}).SetFolderCapability(ctx, vault, device, true) }()
	select {
	case <-gate.ready:
	case err = <-result:
		t.Fatalf("declaration failed before commit: %v", err)
	case <-ctx.Done():
		t.Fatal("declaration did not reach commit")
	}
	ddl, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = ddl.Exec(ctx, `SET LOCAL lock_timeout='100ms'`); err != nil {
		ddl.Rollback(ctx)
		t.Fatal(err)
	}
	_, failure := ddl.Exec(ctx, `ALTER TABLE devices DISABLE TRIGGER jasync_folder_device_guard`)
	ddl.Rollback(ctx)
	var lockErr *pgconn.PgError
	if !errors.As(failure, &lockErr) || lockErr.Code != "55P03" {
		t.Fatalf("guard DDL not blocked: %v", failure)
	}
	close(gate.release)
	released = true
	if err = <-result; err != nil {
		t.Fatal(err)
	}
}

func TestCapabilityDeclarationAfterConcurrentRevocation(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err = migrations.Apply(ctx, pool); err != nil {
		t.Fatal(err)
	}
	vault, device := "d1000000-0000-4000-8000-000000000001", "d2000000-0000-4000-8000-000000000001"
	token := make([]byte, 32)
	token[0] = 83
	if err = (Store{DB: pool}).Bootstrap(ctx, vault, device, token); err != nil {
		t.Fatal(err)
	}
	gate := gatedCommitDB{pool: pool, ready: make(chan struct{}), release: make(chan struct{})}
	released := false
	defer func() {
		if !released {
			close(gate.release)
		}
	}()
	revoked := make(chan error, 1)
	go func() { revoked <- (Store{DB: gate}).Revoke(ctx, vault, device) }()
	select {
	case <-gate.ready:
	case err = <-revoked:
		t.Fatalf("revocation before commit: %v", err)
	case <-ctx.Done():
		t.Fatal("revocation timeout")
	}
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	pid := conn.PgConn().PID()
	result := make(chan error, 1)
	go func() { result <- (Store{DB: conn}).SetFolderCapability(ctx, vault, device, true) }()
	for {
		var waiting bool
		if err = pool.QueryRow(ctx, `SELECT COALESCE((SELECT wait_event_type='Lock' FROM pg_stat_activity WHERE pid=$1),false)`, pid).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		select {
		case err = <-result:
			t.Fatalf("declaration returned before revocation: %v", err)
		case <-ctx.Done():
			t.Fatal("declaration did not wait")
		case <-time.After(5 * time.Millisecond):
		}
	}
	close(gate.release)
	released = true
	if err = <-revoked; err != nil {
		t.Fatal(err)
	}
	if err = <-result; !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked declaration: %v", err)
	}
	var unknown bool
	if err = pool.QueryRow(ctx, `SELECT folder_v4_supported IS NULL FROM devices WHERE id=$1`, device).Scan(&unknown); err != nil || !unknown {
		t.Fatalf("declaration changed after revocation: %v", err)
	}
}
