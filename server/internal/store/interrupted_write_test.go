package store

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/migrations"
)

// This test installs a temporary trigger and must only run on the isolated test database.
func TestInterruptedRevisionInsertRollsBackAndRetries(t *testing.T) {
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
	vault, device := "bc22ce74-0000-4000-8000-000000000001", "bc22ce74-0000-4000-8000-000000000002"
	op := Operation{VaultID: vault, DeviceID: device, ID: "bc22ce74-0000-4000-8000-000000000003", FileID: "bc22ce74-0000-4000-8000-000000000004", Kind: "put", ProtocolVersion: 1, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
	s := Store{DB: pool}
	if err = s.Bootstrap(ctx, vault, device, make([]byte, 32)); err != nil {
		t.Fatal(err)
	}
	// Block only this synthetic revision after insertion and before transaction commit.
	_, err = pool.Exec(ctx, `CREATE FUNCTION jasync_test_block_revision() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.operation_id = 'bc22ce74-0000-4000-8000-000000000003'::uuid THEN PERFORM pg_advisory_xact_lock(1944312345); END IF; RETURN NEW; END $$;
		CREATE TRIGGER jasync_test_block_revision AFTER INSERT ON revisions FOR EACH ROW EXECUTE FUNCTION jasync_test_block_revision()`)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		_, err := pool.Exec(context.Background(), `DROP TRIGGER IF EXISTS jasync_test_block_revision ON revisions; DROP FUNCTION IF EXISTS jasync_test_block_revision()`)
		if err != nil {
			t.Error(err)
		}
	}()
	blocker, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer blocker.Rollback(context.Background())
	if _, err = blocker.Exec(ctx, `SELECT pg_advisory_xact_lock(1944312345)`); err != nil {
		t.Fatal(err)
	}
	writeCtx, stopWrite := context.WithCancel(ctx)
	result := make(chan error, 1)
	go func() { _, err := s.Apply(writeCtx, op); result <- err }()
	waiting := false
	for !waiting {
		if err = pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=1944312345 AND NOT granted)`).Scan(&waiting); err != nil {
			stopWrite()
			t.Fatal(err)
		}
		if !waiting {
			select {
			case <-ctx.Done():
				stopWrite()
				t.Fatal("write did not reach transaction barrier")
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
	stopWrite()
	if err = <-result; err == nil {
		t.Fatal("interrupted write unexpectedly succeeded")
	}
	if err = blocker.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	// Wait for PostgreSQL to complete rollback before inspecting durable state.
	var cursor, stored, revisions, files, operations int64
	if err = pool.QueryRow(ctx, `SELECT cursor,stored_ciphertext_bytes,(SELECT count(*) FROM revisions WHERE vault_id=$1),(SELECT count(*) FROM files WHERE vault_id=$1),(SELECT count(*) FROM operations WHERE vault_id=$1) FROM vaults WHERE id=$1`, vault).Scan(&cursor, &stored, &revisions, &files, &operations); err != nil {
		t.Fatal(err)
	}
	if cursor != 0 || stored != 0 || revisions != 0 || files != 0 || operations != 0 {
		t.Fatalf("partial state: %d %d %d %d %d", cursor, stored, revisions, files, operations)
	}
	for i := 0; i < 2; i++ {
		if cursor, err = s.Apply(ctx, op); err != nil || cursor != 1 {
			t.Fatalf("retry %d: cursor=%d error=%v", i, cursor, err)
		}
	}
	if err = pool.QueryRow(ctx, `SELECT cursor,stored_ciphertext_bytes,(SELECT count(*) FROM revisions WHERE vault_id=$1),(SELECT count(*) FROM files WHERE vault_id=$1),(SELECT count(*) FROM operations WHERE vault_id=$1) FROM vaults WHERE id=$1`, vault).Scan(&cursor, &stored, &revisions, &files, &operations); err != nil {
		t.Fatal(err)
	}
	if cursor != 1 || stored != 16 || revisions != 1 || files != 1 || operations != 1 {
		t.Fatalf("retry state: %d %d %d %d %d", cursor, stored, revisions, files, operations)
	}
}
