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
	if cursor, err := s.VaultCursor(ctx, vault, device); err != nil || cursor != 1 {
		t.Fatalf("legacy cursor: %d %v", cursor, err)
	}
	if _, err = pool.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, vault); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Apply(ctx, op); !errors.Is(err, ErrFolderMode) {
		t.Fatalf("legacy retry allowed: %v", err)
	}
	if _, err = s.VaultCursor(ctx, vault, device); !errors.Is(err, ErrFolderMode) {
		t.Fatalf("legacy cursor after activation: %v", err)
	}
	if cursor, err := s.VaultCursorFolderV4(ctx, vault, device); err != nil || cursor != 1 {
		t.Fatalf("v4 cursor: %d %v", cursor, err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,nonce,ciphertext) VALUES($1,2,$2,0,$3,$4,'put',1,$5,$6)`, vault, "e9000000-0000-4000-8000-000000000051", device, "e9000000-0000-4000-8000-000000000052", make([]byte, 12), make([]byte, 16))
	if err == nil {
		t.Fatal("legacy direct insert accepted after folder activation")
	}
	if cursor, err := s.ApplyFolderV4(ctx, op); err != nil || cursor != 1 {
		t.Fatalf("v4 retry historical operation: %d %v", cursor, err)
	}
	newLegacy := op
	newLegacy.ID = "e9000000-0000-4000-8000-000000000046"
	if _, err = s.ApplyFolderV4(ctx, newLegacy); !errors.Is(err, ErrInvalid) {
		t.Fatalf("new legacy write accepted after activation: %v", err)
	}
	v2 := op
	v2.ID = "e9000000-0000-4000-8000-000000000043"
	v2.FileID = "e9000000-0000-4000-8000-000000000044"
	v2.ProtocolVersion = 2
	v2.PayloadFormat = 4
	if _, err = s.Apply(ctx, v2); !errors.Is(err, ErrInvalid) {
		t.Fatalf("legacy path accepted v2: %v", err)
	}
	if _, err = s.ApplyFolderV4(ctx, v2); !errors.Is(err, ErrInvalid) {
		t.Fatalf("unconditional creation accepted: %v", err)
	}
	v2.CheckVaultCursor, v2.ExpectedVaultCursor = true, 1
	if cursor, err := s.ApplyFolderV4(ctx, v2); err != nil || cursor != 2 {
		t.Fatalf("v2 write: %d %v", cursor, err)
	}
	if cursor, err := s.ApplyFolderV4(ctx, v2); err != nil || cursor != 2 {
		t.Fatalf("v2 replay: %d %v", cursor, err)
	}
	withoutCut := v2
	withoutCut.CheckVaultCursor, withoutCut.ExpectedVaultCursor = false, 0
	if cursor, err := s.ApplyFolderV4(ctx, withoutCut); err != nil || cursor != 2 {
		t.Fatalf("committed replay without precondition: %d %v", cursor, err)
	}
	for _, format := range []int{1, 2, 3, 4} {
		move := withoutCut
		move.ID = "e9000000-0000-4000-8000-000000000049"
		move.Base = 2
		move.PayloadFormat = format
		if _, err = s.ApplyFolderV4(ctx, move); !errors.Is(err, ErrInvalid) {
			t.Fatalf("unconditional path format %d accepted: %v", format, err)
		}
	}
	different := v2
	different.PayloadFormat = 3
	if _, err = s.ApplyFolderV4(ctx, different); !errors.Is(err, ErrOperationReuse) {
		t.Fatalf("changed format replay accepted: %v", err)
	}
	for _, format := range []int{0, 5} {
		invalid := v2
		invalid.ID = "e9000000-0000-4000-8000-000000000045"
		invalid.PayloadFormat = format
		if _, err = s.ApplyFolderV4(ctx, invalid); !errors.Is(err, ErrInvalid) {
			t.Fatalf("invalid format %d: %v", format, err)
		}
	}
	check := func(r Revision) {
		t.Helper()
		if r.ProtocolVersion != 2 || r.PayloadFormat == nil || *r.PayloadFormat != 4 {
			t.Fatalf("v2 metadata missing: %+v", r)
		}
	}
	r, err := s.RevisionFolderV4(ctx, vault, device, 2)
	if err != nil {
		t.Fatal(err)
	}
	check(r)
	if rows, err := s.ChangesFolderV4(ctx, vault, device, 1, 1); err != nil || len(rows) != 1 {
		t.Fatalf("v2 changes: %d %v", len(rows), err)
	} else {
		check(rows[0])
	}
	if rows, err := s.HistoryFolderV4(ctx, vault, device, v2.FileID, 0); err != nil || len(rows) != 1 {
		t.Fatalf("v2 history: %d %v", len(rows), err)
	} else {
		check(rows[0])
	}
	if cut, rows, err := s.SnapshotPageFolderV4(ctx, vault, device, nil, &op.FileID); err != nil || cut != 2 || len(rows) != 1 {
		t.Fatalf("v2 snapshot: %d %d %v", cut, len(rows), err)
	} else {
		check(rows[0])
	}
	if rows, err := s.ChangesFolderV4(ctx, vault, device, 0, 1); err != nil || len(rows) != 1 {
		t.Fatalf("v4 changes: %d %v", len(rows), err)
	}
	if cut, rows, err := s.SnapshotPageFolderV4(ctx, vault, device, nil, nil); err != nil || cut != 2 || len(rows) != 1 {
		t.Fatalf("v4 snapshot: %d %d %v", cut, len(rows), err)
	}
	if old, err := s.RevisionFolderV4(ctx, vault, device, 1); err != nil || old.PayloadFormat != nil || old.ProtocolVersion != 1 {
		t.Fatalf("historical revision changed: %v", err)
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
	if _, err = s.VaultCursorFolderV4(ctx, vault, device); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked cursor: %v", err)
	}
	if active, err := s.DeviceActiveFolderV4(ctx, vault, device); err != nil || active {
		t.Fatalf("revoked v4 event eligibility: %t %v", active, err)
	}
}
