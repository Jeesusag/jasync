package store

import (
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/migrations"
)

type gatedCommitDB struct {
	pool    *pgxpool.Pool
	ready   chan struct{}
	release chan struct{}
}

func (d gatedCommitDB) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	return d.pool.QueryRow(ctx, sql, args...)
}
func (d gatedCommitDB) Begin(ctx context.Context) (pgx.Tx, error) {
	tx, err := d.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	return gatedCommitTx{Tx: tx, ready: d.ready, release: d.release}, nil
}

type gatedCommitTx struct {
	pgx.Tx
	ready   chan struct{}
	release chan struct{}
}

func (t gatedCommitTx) Commit(ctx context.Context) error {
	close(t.ready)
	select {
	case <-t.release:
		return t.Tx.Commit(ctx)
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Revocation wins the vault lock while redemption is already in progress.
// The invitation must remain unconsumed and no new device may be created.
func TestRevocationBeforeConcurrentPairingCommit(t *testing.T) {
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
	vault, issuer := "b1000000-0000-4000-8000-000000000001", "b2000000-0000-4000-8000-000000000001"
	token := make([]byte, 32)
	token[0] = 73
	store := Store{DB: pool}
	if err = store.Bootstrap(ctx, vault, issuer, token); err != nil {
		t.Fatal(err)
	}
	code, err := store.IssuePairing(ctx, vault, issuer)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(code)
	gate := gatedCommitDB{pool: pool, ready: make(chan struct{}), release: make(chan struct{})}
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(gate.release) }) }
	defer release()
	revoked := make(chan error, 1)
	go func() { revoked <- (Store{DB: gate}).Revoke(ctx, vault, issuer) }()
	select {
	case <-gate.ready:
	case e := <-revoked:
		t.Fatalf("revocation failed before commit: %v", e)
	case <-ctx.Done():
		t.Fatal("revocation did not reach commit")
	}
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	pid := conn.PgConn().PID()
	result := make(chan error, 1)
	go func() { _, e := (Store{DB: conn}).RedeemPairing(ctx, code); result <- e }()
	// Inspect the actual PostgreSQL wait, rather than assuming a sleep proves
	// that redemption reached the vault lock.
	for {
		var waiting bool
		if err = pool.QueryRow(ctx, `SELECT COALESCE((SELECT wait_event_type='Lock' FROM pg_stat_activity WHERE pid=$1),false)`, pid).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		select {
		case e := <-result:
			t.Fatalf("pairing returned before lock release: %v", e)
		case <-ctx.Done():
			t.Fatal("pairing did not reach vault lock")
		case <-time.After(5 * time.Millisecond):
		}
	}
	release()
	if err = <-revoked; err != nil {
		t.Fatal(err)
	}
	if err = <-result; !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("pairing after revocation: %v", err)
	}
	hash := sha256.Sum256(code)
	var consumed bool
	var count int
	if err = pool.QueryRow(ctx, `SELECT consumed_at IS NOT NULL FROM pairing_codes WHERE code_hash=$1`, hash[:]).Scan(&consumed); err != nil {
		t.Fatal(err)
	}
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM devices WHERE vault_id=$1`, vault).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if consumed || count != 1 {
		t.Fatalf("invitation consumed=%t device count=%d", consumed, count)
	}
}

func TestPairingStopsWhenConsumptionGuardIsDisabled(t *testing.T) {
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
	vault, issuer := "b1000000-0000-4000-8000-000000000002", "b2000000-0000-4000-8000-000000000002"
	token := make([]byte, 32)
	token[0] = 74
	s := Store{DB: pool}
	if err = s.Bootstrap(ctx, vault, issuer, token); err != nil {
		t.Fatal(err)
	}
	code, err := s.IssuePairing(ctx, vault, issuer)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(code)
	if _, err = pool.Exec(ctx, `ALTER TABLE pairing_codes DISABLE TRIGGER jasync_immutable_pairing_consumption`); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := pool.Exec(context.Background(), `ALTER TABLE pairing_codes ENABLE TRIGGER jasync_immutable_pairing_consumption`); err != nil {
			t.Errorf("restore pairing guard: %v", err)
		}
	}()
	if _, err = s.RedeemPairing(ctx, code); err == nil {
		t.Fatal("pairing succeeded without the consumption guard")
	}
	hash := sha256.Sum256(code)
	var consumed bool
	var count int
	if err = pool.QueryRow(ctx, `SELECT consumed_at IS NOT NULL FROM pairing_codes WHERE code_hash=$1`, hash[:]).Scan(&consumed); err != nil {
		t.Fatal(err)
	}
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM devices WHERE vault_id=$1`, vault).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if consumed || count != 1 {
		t.Fatalf("invitation consumed=%t device count=%d", consumed, count)
	}
	if _, err = pool.Exec(ctx, `ALTER TABLE pairing_codes ENABLE TRIGGER jasync_immutable_pairing_consumption`); err != nil {
		t.Fatal(err)
	}
	if _, err = s.RedeemPairing(ctx, code); err != nil {
		t.Fatalf("pairing did not recover after guard restoration: %v", err)
	}
}
