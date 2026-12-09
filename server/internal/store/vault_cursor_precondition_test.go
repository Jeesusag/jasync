package store

import (
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/migrations"
)

func TestVaultCursorPreconditionSerializesConcurrentWrites(t *testing.T) {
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
	vault, device := "ef000000-0000-4000-8000-000000000001", "ef000000-0000-4000-8000-000000000002"
	s := Store{DB: pool}
	token := make([]byte, 32)
	token[0] = 0x8d
	if err = s.Bootstrap(ctx, vault, device, token); err != nil {
		t.Fatal(err)
	}
	if err = s.SetFolderCapability(ctx, vault, device, true); err != nil {
		t.Fatal(err)
	}
	device2 := "ef000000-0000-4000-8000-000000000007"
	token[0] = 0x8e
	tokenHash := sha256.Sum256(token)
	if _, err = pool.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES($1,$2,$3)`, device2, vault, tokenHash[:]); err != nil {
		t.Fatal(err)
	}
	if err = s.SetFolderCapability(ctx, vault, device2, true); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, vault); err != nil {
		t.Fatal(err)
	}
	base := Operation{VaultID: vault, DeviceID: device, Kind: "put", ProtocolVersion: 2, PayloadFormat: 1, CheckVaultCursor: true, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
	ops := []Operation{base, base}
	ops[0].ID, ops[0].FileID = "ef000000-0000-4000-8000-000000000003", "ef000000-0000-4000-8000-000000000004"
	ops[1].ID, ops[1].FileID = "ef000000-0000-4000-8000-000000000005", "ef000000-0000-4000-8000-000000000006"
	ops[1].DeviceID = device2
	type result struct {
		cursor int64
		err    error
	}
	results := make([]result, 2)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range ops {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			results[i].cursor, results[i].err = s.ApplyFolderV4(ctx, ops[i])
		}(i)
	}
	close(start)
	wg.Wait()
	winner, loser := -1, -1
	for i, result := range results {
		if result.err == nil && result.cursor == 1 {
			winner = i
		} else if errors.Is(result.err, ErrConflict) {
			loser = i
		} else {
			t.Fatalf("unexpected result %d: %d %v", i, result.cursor, result.err)
		}
	}
	if winner < 0 || loser < 0 {
		t.Fatal("expected one successful write and one conflict")
	}
	if cursor, err := s.ApplyFolderV4(ctx, ops[winner]); err != nil || cursor != 1 {
		t.Fatalf("stale precondition must not break committed retry: %d %v", cursor, err)
	}
	ops[winner].ExpectedVaultCursor = 123
	if cursor, err := s.ApplyFolderV4(ctx, ops[winner]); err != nil || cursor != 1 {
		t.Fatalf("changed precondition must not change committed retry: %d %v", cursor, err)
	}
	changed := ops[winner]
	changed.Ciphertext = append([]byte(nil), changed.Ciphertext...)
	changed.Ciphertext[0] ^= 1
	if _, err := s.ApplyFolderV4(ctx, changed); !errors.Is(err, ErrOperationReuse) {
		t.Fatalf("changed payload must reject operation reuse: %v", err)
	}
	if _, err := s.ApplyFolderV4(ctx, ops[loser]); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale operation unexpectedly accepted: %v", err)
	}
	ops[loser].ExpectedVaultCursor = 1
	if cursor, err := s.ApplyFolderV4(ctx, ops[loser]); err != nil || cursor != 2 {
		t.Fatalf("retry at updated cut: %d %v", cursor, err)
	}
}

func TestLegacyCursorPreconditionSerializesConcurrentWrites(t *testing.T) {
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
	vault, device := "ef100000-0000-4000-8000-000000000001", "ef100000-0000-4000-8000-000000000002"
	s := Store{DB: pool}
	token := make([]byte, 32)
	token[0] = 0x9e
	if err = s.Bootstrap(ctx, vault, device, token); err != nil {
		t.Fatal(err)
	}
	base := Operation{VaultID: vault, DeviceID: device, Kind: "put", ProtocolVersion: 1, CheckVaultCursor: true, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
	ops := []Operation{base, base}
	ops[0].ID, ops[0].FileID = "ef100000-0000-4000-8000-000000000003", "ef100000-0000-4000-8000-000000000004"
	ops[1].ID, ops[1].FileID = "ef100000-0000-4000-8000-000000000005", "ef100000-0000-4000-8000-000000000006"
	type result struct {
		cursor int64
		err    error
	}
	results := make([]result, 2)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range ops {
		wg.Add(1)
		go func(i int) { defer wg.Done(); <-start; results[i].cursor, results[i].err = s.Apply(ctx, ops[i]) }(i)
	}
	close(start)
	wg.Wait()
	winner, loser := -1, -1
	for i, r := range results {
		if r.err == nil && r.cursor == 1 {
			winner = i
		} else if errors.Is(r.err, ErrConflict) {
			loser = i
		} else {
			t.Fatalf("unexpected result: %d %v", r.cursor, r.err)
		}
	}
	if winner < 0 || loser < 0 {
		t.Fatal("expected one success and one conflict")
	}
	if cursor, err := s.Apply(ctx, ops[winner]); err != nil || cursor != 1 {
		t.Fatalf("lost acknowledgement retry: %d %v", cursor, err)
	}
	ops[loser].ExpectedVaultCursor = 1
	if cursor, err := s.Apply(ctx, ops[loser]); err != nil || cursor != 2 {
		t.Fatalf("updated cut retry: %d %v", cursor, err)
	}
}
