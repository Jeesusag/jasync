package store

import (
	"context"
	"errors"
	"fmt"
	"os"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/migrations"
)

func TestCancellationAndDelayedSubmissionAreSerialized(t *testing.T) {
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
	v, d := "a1000000-0000-4000-8000-000000000001", "a2000000-0000-4000-8000-000000000001"
	token := make([]byte, 32)
	token[0] = 41
	s := Store{DB: pool}
	if err = s.Bootstrap(ctx, v, d, token); err != nil {
		t.Fatal(err)
	}
	op := Operation{VaultID: v, DeviceID: d, ID: "a3000000-0000-4000-8000-000000000001", FileID: "a4000000-0000-4000-8000-000000000001", Kind: "put", ProtocolVersion: 1, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
	// Even callers bypassing readiness must not write while the reservation
	// trigger is disabled. Both API operations must leave history untouched.
	if _, err = pool.Exec(ctx, `ALTER TABLE revisions DISABLE TRIGGER jasync_reserve_revision_operation`); err != nil {
		t.Fatal(err)
	}
	defer pool.Exec(context.Background(), `ALTER TABLE revisions ENABLE TRIGGER jasync_reserve_revision_operation`)
	if _, err = s.Apply(ctx, op); err == nil {
		t.Fatal("write accepted with disabled integrity trigger")
	}
	if err = s.CancelOperation(ctx, v, d, op.ID); err == nil {
		t.Fatal("cancellation accepted with disabled integrity trigger")
	}
	var unchanged int
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM revisions WHERE vault_id=$1`, v).Scan(&unchanged); err != nil || unchanged != 0 {
		t.Fatalf("revision changed: %d %v", unchanged, err)
	}
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM cancelled_operations WHERE vault_id=$1`, v).Scan(&unchanged); err != nil || unchanged != 0 {
		t.Fatalf("cancellation changed: %d %v", unchanged, err)
	}
	if _, err = pool.Exec(ctx, `ALTER TABLE revisions ENABLE TRIGGER jasync_reserve_revision_operation`); err != nil {
		t.Fatal(err)
	}
	var definition string
	if err = pool.QueryRow(ctx, `SELECT pg_get_functiondef('jasync_reserve_revision_operation()'::regprocedure)`).Scan(&definition); err != nil {
		t.Fatal(err)
	}
	defer pool.Exec(context.Background(), definition)
	if _, err = pool.Exec(ctx, `CREATE OR REPLACE FUNCTION jasync_reserve_revision_operation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$`); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Apply(ctx, op); err == nil {
		t.Fatal("write accepted with altered integrity function")
	}
	if err = s.CancelOperation(ctx, v, d, op.ID); err == nil {
		t.Fatal("cancellation accepted with altered integrity function")
	}
	if _, err = pool.Exec(ctx, definition); err != nil {
		t.Fatal(err)
	}

	// Hold a verified write transaction open and ensure trigger DDL cannot
	// change the protection between verification and commit.
	guarded, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err = migrations.VerifyForWrite(ctx, guarded); err != nil {
		guarded.Rollback(ctx)
		t.Fatal(err)
	}
	for _, statement := range []string{
		`ALTER TABLE revisions DISABLE TRIGGER jasync_reserve_revision_operation`,
		`ALTER TABLE pairing_codes DISABLE TRIGGER jasync_immutable_pairing_consumption`,
		`ALTER TABLE pairing_codes DISABLE TRIGGER jasync_immutable_pairing_binding`,
		`ALTER TABLE pairing_codes DISABLE TRIGGER jasync_immutable_pairing_cancellation`,
		`ALTER TABLE vaults DISABLE TRIGGER jasync_folder_activation_guard`,
		`ALTER TABLE devices DISABLE TRIGGER jasync_folder_device_guard`,
		`ALTER TABLE pairing_codes DISABLE TRIGGER jasync_immutable_pairing_folder_support`,
		`ALTER TABLE vault_recovery_envelopes DISABLE TRIGGER jasync_initial_recovery_guard`,
		`ALTER TABLE vault_recovery_envelopes DISABLE TRIGGER jasync_immutable_recovery`,
		`ALTER TABLE vault_recovery_envelopes DISABLE TRIGGER jasync_no_truncate_recovery`,
	} {
		ddl, err := pool.Begin(ctx)
		if err != nil {
			guarded.Rollback(ctx)
			t.Fatal(err)
		}
		if _, err = ddl.Exec(ctx, `SET LOCAL lock_timeout='100ms'`); err != nil {
			ddl.Rollback(ctx)
			guarded.Rollback(ctx)
			t.Fatal(err)
		}
		_, ddlErr := ddl.Exec(ctx, statement)
		ddl.Rollback(ctx)
		var lockErr *pgconn.PgError
		if !errors.As(ddlErr, &lockErr) || lockErr.Code != "55P03" {
			guarded.Rollback(ctx)
			t.Fatalf("trigger DDL was not blocked: %v", ddlErr)
		}
	}
	guarded.Rollback(ctx)
	start := make(chan struct{})
	applied, cancelled := make(chan error, 1), make(chan error, 1)
	go func() { <-start; _, err := s.Apply(ctx, op); applied <- err }()
	go func() { <-start; cancelled <- s.CancelOperation(ctx, v, d, op.ID) }()
	close(start)
	a, c := <-applied, <-cancelled
	switch {
	case a == nil && errors.Is(c, ErrConflict):
		if _, err := s.Apply(ctx, op); err != nil {
			t.Fatalf("committed operation must remain retryable: %v", err)
		}
	case errors.Is(a, ErrCancelled) && c == nil:
		if err := s.CancelOperation(ctx, v, d, op.ID); err != nil {
			t.Fatalf("cancellation retry: %v", err)
		}
		if _, err := s.Apply(ctx, op); !errors.Is(err, ErrCancelled) {
			t.Fatalf("cancelled operation was accepted: %v", err)
		}
	default:
		t.Fatalf("invalid race outcome apply=%v cancel=%v", a, c)
	}
	// Exercise both orderings deterministically as well as the concurrent race.
	late := op
	late.ID = "a3000000-0000-4000-8000-000000000002"
	late.FileID = "a4000000-0000-4000-8000-000000000002"
	if err := s.CancelOperation(ctx, v, d, late.ID); err != nil {
		t.Fatalf("cancel before submission: %v", err)
	}
	if err := s.VerifyCancellation(ctx, v, d, late.ID); err != nil {
		t.Fatalf("cancelled outcome readback: %v", err)
	}
	other := "a2000000-0000-4000-8000-000000000002"
	if _, err := pool.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES($1,$2,decode(repeat('ab',32),'hex'))`, other, v); err != nil {
		t.Fatal(err)
	}
	if err := s.VerifyCancellation(ctx, v, other, late.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("other device verified cancellation: %v", err)
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE revisions DISABLE TRIGGER jasync_reserve_revision_operation`); err != nil {
		t.Fatal(err)
	}
	if err := s.VerifyCancellation(ctx, v, d, late.ID); err == nil {
		t.Fatal("readback accepted disabled integrity trigger")
	}
	if _, err := pool.Exec(ctx, `ALTER TABLE revisions ENABLE TRIGGER jasync_reserve_revision_operation`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Apply(ctx, late); !errors.Is(err, ErrCancelled) {
		t.Fatalf("delayed submission must remain cancelled: %v", err)
	}
	committed := op
	committed.ID = "a3000000-0000-4000-8000-000000000003"
	committed.FileID = "a4000000-0000-4000-8000-000000000003"
	first, err := s.Apply(ctx, committed)
	if err != nil {
		t.Fatalf("commit before cancellation: %v", err)
	}
	if err := s.CancelOperation(ctx, v, d, committed.ID); !errors.Is(err, ErrConflict) {
		t.Fatalf("committed operation must not be cancelled: %v", err)
	}
	if err := s.VerifyCancellation(ctx, v, d, committed.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("committed operation verified as cancelled: %v", err)
	}
	if retried, err := s.Apply(ctx, committed); err != nil || retried != first {
		t.Fatalf("committed operation retry: %d %v", retried, err)
	}

	// Model an old writer that began before cancellation and never checks the
	// cancelled_operations table. The unique disposition must still stop it.
	staleID := "a3000000-0000-4000-8000-000000000004"
	tx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	var before int
	if err = tx.QueryRow(ctx, `SELECT count(*) FROM cancelled_operations WHERE vault_id=$1`, v).Scan(&before); err != nil {
		t.Fatal(err)
	}
	if err = s.CancelOperation(ctx, v, d, staleID); err != nil {
		t.Fatal(err)
	}
	_, err = tx.Exec(ctx, `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,nonce,ciphertext) VALUES($1,100,$2,0,$3,$4,'put',1,$5,$6)`, v, "a4000000-0000-4000-8000-000000000004", d, staleID, make([]byte, 12), make([]byte, 16))
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || (pgErr.Code != "23505" && pgErr.Code != "40001") {
		t.Fatalf("stale writer was not fenced: %v", err)
	}
	if err = tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	var count int
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM revisions WHERE vault_id=$1 AND operation_id=$2`, v, staleID).Scan(&count); err != nil || count != 0 {
		t.Fatalf("cancelled revision persisted: %d %v", count, err)
	}

	// A historical revision without an operations row still blocks cancellation.
	rawID := "a3000000-0000-4000-8000-000000000005"
	_, err = pool.Exec(ctx, `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,nonce,ciphertext) VALUES($1,101,$2,0,$3,$4,'put',1,$5,$6)`, v, "a4000000-0000-4000-8000-000000000005", d, rawID, make([]byte, 12), make([]byte, 16))
	if err != nil {
		t.Fatal(err)
	}
	if err = s.CancelOperation(ctx, v, d, rawID); !errors.Is(err, ErrConflict) {
		t.Fatalf("historical revision accepted cancellation: %v", err)
	}
	// Race a legacy writer against cancellation. The losing transaction must
	// fail; both dispositions for the same ID must never commit.
	for i := 0; i < 10; i++ {
		id := fmt.Sprintf("a3000000-0000-4000-8000-%012d", 100+i)
		file := fmt.Sprintf("a4000000-0000-4000-8000-%012d", 100+i)
		start := make(chan struct{})
		inserted := make(chan error, 1)
		cancelled := make(chan error, 1)
		go func() {
			<-start
			_, err := pool.Exec(ctx, `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,nonce,ciphertext) VALUES($1,$2,$3,0,$4,$5,'put',1,$6,$7)`, v, 200+i, file, d, id, make([]byte, 12), make([]byte, 16))
			inserted <- err
		}()
		go func() { <-start; cancelled <- s.CancelOperation(ctx, v, d, id) }()
		close(start)
		writeErr, cancelErr := <-inserted, <-cancelled
		var conflict *pgconn.PgError
		if !(writeErr == nil && errors.Is(cancelErr, ErrConflict)) && !(cancelErr == nil && errors.As(writeErr, &conflict) && conflict.Code == "23505") {
			t.Fatalf("legacy race: write=%v cancel=%v", writeErr, cancelErr)
		}
	}
	// Mutation checks execute inside rolled-back transactions, including the
	// unexpected-success path, so the synthetic history is never destroyed.
	for _, statement := range []string{
		`UPDATE revisions SET ciphertext=ciphertext WHERE vault_id=$1`,
		`DELETE FROM revisions WHERE vault_id=$1`,
		`UPDATE cancelled_operations SET operation_id=operation_id WHERE vault_id=$1`,
		`DELETE FROM cancelled_operations WHERE vault_id=$1`,
		`UPDATE operation_dispositions SET disposition=disposition WHERE vault_id=$1`,
		`DELETE FROM operation_dispositions WHERE vault_id=$1`,
		`UPDATE operations SET request_hash=request_hash WHERE vault_id=$1`,
		`DELETE FROM operations WHERE vault_id=$1`,
	} {
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		_, mutationErr := tx.Exec(ctx, statement, v)
		if err = tx.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		var rejected *pgconn.PgError
		if !errors.As(mutationErr, &rejected) || rejected.Code != "55000" {
			t.Fatalf("history mutation was not rejected: %s: %v", statement, mutationErr)
		}
	}
	for _, table := range []string{"cancelled_operations", "operation_dispositions", "operations"} {
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		_, mutationErr := tx.Exec(ctx, "TRUNCATE "+pgx.Identifier{table}.Sanitize())
		if err = tx.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		var rejected *pgconn.PgError
		if !errors.As(mutationErr, &rejected) || rejected.Code != "55000" {
			t.Fatalf("history truncate was not rejected: %s: %v", table, mutationErr)
		}
	}
}
