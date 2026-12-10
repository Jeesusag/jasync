package store

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/migrations"
)

func TestRecoveryInitializationRequiresEmptyHistory(t *testing.T) {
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
	s := Store{DB: pool}
	envelope := RecoveryEnvelope{Version: 1, KDF: RecoveryKDF, Salt: make([]byte, 16), Nonce: make([]byte, 12), Ciphertext: make([]byte, 48)}
	for i := 0; i < 10; i++ {
		vault := fmt.Sprintf("1ed00000-0000-4000-8000-%012d", i+1)
		device := fmt.Sprintf("1ed00001-0000-4000-8000-%012d", i+1)
		op := Operation{VaultID: vault, DeviceID: device, ID: fmt.Sprintf("1ed00002-0000-4000-8000-%012d", i+1), FileID: fmt.Sprintf("1ed00003-0000-4000-8000-%012d", i+1), Kind: "put", ProtocolVersion: 1, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
		token := bytes.Repeat([]byte{byte(i + 1)}, 32)
		token[0] = 0xec
		if err = s.Bootstrap(ctx, vault, device, token); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			if _, err = s.Apply(ctx, op); err != nil {
				t.Fatal(err)
			}
			if err = s.SetRecovery(ctx, vault, device, envelope); !errors.Is(err, ErrConflict) {
				t.Fatalf("history accepted new recovery: %v", err)
			}
			if _, err = s.GetRecovery(ctx, vault, device); !errors.Is(err, ErrNotFound) {
				t.Fatalf("unexpected recovery: %v", err)
			}
			if _, err = pool.Exec(ctx, `INSERT INTO vault_recovery_envelopes(vault_id,version,kdf,salt,nonce,ciphertext) VALUES($1,1,$2,$3,$4,$5)`, vault, RecoveryKDF, envelope.Salt, envelope.Nonce, envelope.Ciphertext); err == nil {
				t.Fatal("direct insertion bypassed the recovery guard")
			}
			// Simulate an inconsistent cursor while retaining the immutable revision.
			if _, err = pool.Exec(ctx, `UPDATE vaults SET cursor=0 WHERE id=$1`, vault); err != nil {
				t.Fatal(err)
			}
			if err = s.SetRecovery(ctx, vault, device, envelope); !errors.Is(err, ErrConflict) {
				t.Fatalf("recovery accepted after cursor rollback: %v", err)
			}
			if _, err = pool.Exec(ctx, `INSERT INTO vault_recovery_envelopes(vault_id,version,kdf,salt,nonce,ciphertext) VALUES($1,1,$2,$3,$4,$5)`, vault, RecoveryKDF, envelope.Salt, envelope.Nonce, envelope.Ciphertext); err == nil {
				t.Fatal("direct insertion accepted after cursor rollback")
			}
			var count int
			if err = pool.QueryRow(ctx, `SELECT count(*) FROM revisions WHERE vault_id=$1`, vault).Scan(&count); err != nil || count != 1 {
				t.Fatalf("historical revision changed: %d %v", count, err)
			}
			continue
		}
		if i == 1 {
			if err = s.SetRecovery(ctx, vault, device, envelope); err != nil {
				t.Fatal(err)
			}
			if _, err = s.Apply(ctx, op); err != nil {
				t.Fatal(err)
			}
			if err = s.SetRecovery(ctx, vault, device, envelope); err != nil {
				t.Fatalf("exact retry after history: %v", err)
			}
			changed := envelope
			changed.Ciphertext = bytes.Repeat([]byte{1}, 48)
			if err = s.SetRecovery(ctx, vault, device, changed); !errors.Is(err, ErrConflict) {
				t.Fatalf("replacement accepted: %v", err)
			}
			for _, statement := range []string{`UPDATE vault_recovery_envelopes SET ciphertext=ciphertext WHERE vault_id=$1`, `DELETE FROM vault_recovery_envelopes WHERE vault_id=$1`} {
				if _, err = pool.Exec(ctx, statement, vault); err == nil {
					t.Fatal("recovery envelope was mutable")
				}
			}
			if _, err = pool.Exec(ctx, `TRUNCATE vault_recovery_envelopes`); err == nil {
				t.Fatal("recovery envelopes were truncated")
			}
			continue
		}
		start := make(chan struct{})
		var wg sync.WaitGroup
		var recoveryErr, writeErr error
		wg.Add(2)
		go func() { defer wg.Done(); <-start; recoveryErr = s.SetRecovery(ctx, vault, device, envelope) }()
		go func() { defer wg.Done(); <-start; _, writeErr = s.Apply(ctx, op) }()
		close(start)
		wg.Wait()
		if writeErr != nil {
			t.Fatalf("revision failed: %v", writeErr)
		}
		if recoveryErr != nil && !errors.Is(recoveryErr, ErrConflict) {
			t.Fatalf("unexpected recovery error: %v", recoveryErr)
		}
		stored, readErr := s.GetRecovery(ctx, vault, device)
		if recoveryErr == nil && (readErr != nil || !bytes.Equal(stored.Ciphertext, envelope.Ciphertext)) {
			t.Fatalf("recovery lost after concurrent write: %v", readErr)
		}
		if errors.Is(recoveryErr, ErrConflict) && !errors.Is(readErr, ErrNotFound) {
			t.Fatalf("conflicting recovery persisted: %v", readErr)
		}
	}
	if _, err = pool.Exec(ctx, `ALTER TABLE vault_recovery_envelopes DISABLE TRIGGER jasync_initial_recovery_guard`); err != nil {
		t.Fatal(err)
	}
	defer pool.Exec(context.Background(), `ALTER TABLE vault_recovery_envelopes ENABLE TRIGGER jasync_initial_recovery_guard`)
	if err = s.SetRecovery(ctx, "1ed00000-0000-4000-8000-000000000002", "1ed00001-0000-4000-8000-000000000002", envelope); err == nil {
		t.Fatal("recovery accepted with disabled guard")
	}
}
