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

func TestFolderAwareRevisionTransactionsEnforceModeAndCapability(t *testing.T) {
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
	vault, device := "e8000000-0000-4000-8000-000000000015", "e9000000-0000-4000-8000-000000000039"
	token := make([]byte, 32)
	token[0], token[1] = 106, 0xfa
	s := Store{DB: pool}
	if err = s.Bootstrap(ctx, vault, device, token); err != nil {
		t.Fatal(err)
	}
	op := Operation{VaultID: vault, DeviceID: device, ID: "e9000000-0000-4000-8000-000000000040", FileID: "e9000000-0000-4000-8000-000000000041", Kind: "put", ProtocolVersion: 1, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
	if _, err = s.ApplyFolderV4(ctx, op); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("undeclared device accepted: %v", err)
	}
	if err = s.SetFolderCapability(ctx, vault, device, true); err != nil {
		t.Fatal(err)
	}
	if _, err = s.ApplyFolderV4(ctx, op); !errors.Is(err, ErrFolderMode) {
		t.Fatalf("v4 write before activation: %v", err)
	}
	if _, err = s.Apply(ctx, op); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, vault); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Apply(ctx, op); !errors.Is(err, ErrFolderMode) {
		t.Fatalf("legacy retry allowed: %v", err)
	}
	if cursor, err := s.ApplyFolderV4(ctx, op); err != nil || cursor != 1 {
		t.Fatalf("v4 retry historical operation: %d %v", cursor, err)
	}
	if rows, err := s.ChangesFolderV4(ctx, vault, device, 0, 1); err != nil || len(rows) != 1 {
		t.Fatalf("v4 changes: %d %v", len(rows), err)
	}
	if cut, rows, err := s.SnapshotPageFolderV4(ctx, vault, device, nil, nil); err != nil || cut != 1 || len(rows) != 1 {
		t.Fatalf("v4 snapshot: %d %d %v", cut, len(rows), err)
	}
	if _, err = s.RevisionFolderV4(ctx, vault, device, 1); err != nil {
		t.Fatal(err)
	}
	if rows, err := s.HistoryFolderV4(ctx, vault, device, op.FileID, 0); err != nil || len(rows) != 1 {
		t.Fatalf("v4 history: %d %v", len(rows), err)
	}
	cancelID := "e9000000-0000-4000-8000-000000000042"
	if err = s.CancelOperationFolderV4(ctx, vault, device, cancelID); err != nil {
		t.Fatal(err)
	}
	if err = s.VerifyCancellationFolderV4(ctx, vault, device, cancelID); err != nil {
		t.Fatal(err)
	}
	if active, err := s.DeviceActiveFolderV4(ctx, vault, device); err != nil || !active {
		t.Fatalf("v4 event eligibility: %t %v", active, err)
	}
	if err = s.Revoke(ctx, vault, device); err != nil {
		t.Fatal(err)
	}
	if _, err = s.ChangesFolderV4(ctx, vault, device, 0, 1); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked v4 read: %v", err)
	}
	if active, err := s.DeviceActiveFolderV4(ctx, vault, device); err != nil || active {
		t.Fatalf("revoked v4 event eligibility: %t %v", active, err)
	}
}
