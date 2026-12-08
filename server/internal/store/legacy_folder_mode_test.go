package store

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/migrations"
)

func TestLegacyRevisionPathsStopAfterFolderModeActivation(t *testing.T) {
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
	vault, device := "e8000000-0000-4000-8000-000000000013", "e9000000-0000-4000-8000-000000000032"
	token := make([]byte, 32)
	token[0], token[1] = 104, 0xfa
	s := Store{DB: pool}
	if err = s.Bootstrap(ctx, vault, device, token); err != nil {
		t.Fatal(err)
	}
	op := Operation{VaultID: vault, DeviceID: device, ID: "e9000000-0000-4000-8000-000000000033", FileID: "e9000000-0000-4000-8000-000000000034", Kind: "put", ProtocolVersion: 1, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
	if _, err = s.Apply(ctx, op); err != nil {
		t.Fatal(err)
	}
	cancelID := "e9000000-0000-4000-8000-000000000035"
	if err = s.CancelOperation(ctx, vault, device, cancelID); err != nil {
		t.Fatal(err)
	}
	if err = s.SetFolderCapability(ctx, vault, device, true); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, vault); err != nil {
		t.Fatal(err)
	}
	checks := []struct {
		name string
		run  func() error
	}{
		{"apply replay", func() error { _, err := s.Apply(ctx, op); return err }},
		{"changes", func() error { _, err := s.Changes(ctx, vault, device, 0, 1); return err }},
		{"snapshot", func() error { _, _, err := s.SnapshotPage(ctx, vault, device, nil, nil); return err }},
		{"revision", func() error { _, err := s.Revision(ctx, vault, device, 1); return err }},
		{"history", func() error { _, err := s.History(ctx, vault, device, op.FileID, 0); return err }},
		{"cancel", func() error { return s.CancelOperation(ctx, vault, device, cancelID) }},
		{"verify cancellation", func() error { return s.VerifyCancellation(ctx, vault, device, cancelID) }},
	}
	for _, check := range checks {
		if err = check.run(); !errors.Is(err, ErrFolderMode) {
			t.Fatalf("%s: %v", check.name, err)
		}
	}
	if active, err := s.DeviceActive(ctx, vault, device); err != nil || active {
		t.Fatalf("legacy event stream remained active: %t %v", active, err)
	}
	if enabled, err := s.FolderV4Mode(ctx, vault, device); err != nil || !enabled {
		t.Fatalf("mode diagnostics unavailable: %t %v", enabled, err)
	}
	var cursor int64
	if err = pool.QueryRow(ctx, `SELECT cursor FROM vaults WHERE id=$1`, vault).Scan(&cursor); err != nil || cursor != 1 {
		t.Fatalf("cursor changed: %d %v", cursor, err)
	}
}

func TestLegacyReadWaitsForFolderModeActivation(t *testing.T) {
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
	vault, device := "e8000000-0000-4000-8000-000000000014", "e9000000-0000-4000-8000-000000000036"
	token := make([]byte, 32)
	token[0], token[1] = 105, 0xfa
	s := Store{DB: pool}
	if err = s.Bootstrap(ctx, vault, device, token); err != nil {
		t.Fatal(err)
	}
	if err = s.SetFolderCapability(ctx, vault, device, true); err != nil {
		t.Fatal(err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, vault); err != nil {
		t.Fatal(err)
	}
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	pid := conn.Conn().PgConn().PID()
	result := make(chan error, 1)
	go func() { _, err := (Store{DB: conn}).Changes(ctx, vault, device, 0, 1); result <- err }()
	writeConn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer writeConn.Release()
	writePID := writeConn.Conn().PgConn().PID()
	writeResult := make(chan error, 1)
	op := Operation{VaultID: vault, DeviceID: device, ID: "e9000000-0000-4000-8000-000000000037", FileID: "e9000000-0000-4000-8000-000000000038", Kind: "put", ProtocolVersion: 1, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
	go func() { _, err := (Store{DB: writeConn}).Apply(ctx, op); writeResult <- err }()
	for {
		var waiting, writeWaiting bool
		if err = pool.QueryRow(ctx, `SELECT COALESCE((SELECT wait_event_type='Lock' FROM pg_stat_activity WHERE pid=$1),false),COALESCE((SELECT wait_event_type='Lock' FROM pg_stat_activity WHERE pid=$2),false)`, pid, writePID).Scan(&waiting, &writeWaiting); err != nil {
			t.Fatal(err)
		}
		if waiting && writeWaiting {
			break
		}
		select {
		case err = <-result:
			t.Fatalf("read returned before activation: %v", err)
		case err = <-writeResult:
			t.Fatalf("write returned before activation: %v", err)
		case <-ctx.Done():
			t.Fatal("read did not wait")
		case <-time.After(5 * time.Millisecond):
		}
	}
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err = <-result; !errors.Is(err, ErrFolderMode) {
		t.Fatalf("legacy read after activation: %v", err)
	}
	if err = <-writeResult; !errors.Is(err, ErrFolderMode) {
		t.Fatalf("legacy write after activation: %v", err)
	}
}
