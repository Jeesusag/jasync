package store

import (
	"context"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/migrations"
)

func TestFolderCapabilityFence(t *testing.T) {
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
	vault, device := "e8000000-0000-4000-8000-000000000005", "e9000000-0000-4000-8000-000000000015"
	token := make([]byte, 32)
	token[0] = 91
	token[1] = 0xfa
	s := Store{DB: pool}
	if err = s.Bootstrap(ctx, vault, device, token); err != nil {
		t.Fatal(err)
	}
	if enabled, err := s.FolderV4Mode(ctx, vault, device); err != nil || enabled {
		t.Fatalf("initial folder mode: %t %v", enabled, err)
	}
	if _, err = pool.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, vault); err == nil {
		t.Fatal("unknown device accepted")
	}
	if err = s.SetFolderCapability(ctx, vault, device, true); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, vault); err != nil {
		t.Fatal(err)
	}
	if enabled, err := s.FolderV4Mode(ctx, vault, device); err != nil || !enabled {
		t.Fatalf("enabled folder mode: %t %v", enabled, err)
	}
	if _, err = pool.Exec(ctx, `ALTER TABLE devices DISABLE TRIGGER jasync_folder_device_guard`); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := pool.Exec(context.Background(), `ALTER TABLE devices ENABLE TRIGGER jasync_folder_device_guard`); err != nil {
			t.Errorf("restore guard: %v", err)
		}
	}()
	if err = s.SetFolderCapability(ctx, vault, device, false); err == nil {
		t.Fatal("capability update accepted while guard disabled")
	}
	if _, err = s.FolderV4Mode(ctx, vault, device); err == nil {
		t.Fatal("mode read accepted while guard disabled")
	}
	var declared bool
	if err = pool.QueryRow(ctx, `SELECT folder_v4_supported FROM devices WHERE id=$1`, device).Scan(&declared); err != nil || !declared {
		t.Fatalf("capability changed while guard disabled: %v", err)
	}
	if _, err = pool.Exec(ctx, `ALTER TABLE devices ENABLE TRIGGER jasync_folder_device_guard`); err != nil {
		t.Fatal(err)
	}
	if err = s.SetFolderCapability(ctx, vault, device, false); err == nil {
		t.Fatal("active device downgraded")
	}
	if _, err = pool.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=false WHERE id=$1`, vault); err == nil {
		t.Fatal("activated vault downgraded")
	}
	if _, err = pool.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES('e9000000-0000-4000-8000-000000000016',$1,decode(repeat('88',32),'hex'))`, vault); err == nil {
		t.Fatal("unknown device admitted")
	}
	if _, err = pool.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash,folder_v4_supported) VALUES('e9000000-0000-4000-8000-000000000016',$1,decode(repeat('88',32),'hex'),true)`, vault); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE devices SET revoked_at=now(),folder_v4_supported=false WHERE id='e9000000-0000-4000-8000-000000000016'`); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE devices SET revoked_at=NULL WHERE id='e9000000-0000-4000-8000-000000000016'`); err == nil {
		t.Fatal("unsupported device reactivated")
	}
	if _, err = s.FolderV4Mode(ctx, vault, "e9000000-0000-4000-8000-000000000016"); err == nil {
		t.Fatal("revoked device read mode")
	}
	tx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, `UPDATE devices SET folder_v4_supported=true WHERE id=$1`, device); err == nil {
		t.Fatal("unsupported isolation accepted")
	}
	_ = tx.Rollback(ctx)
}

func TestFolderActivationAndEnrollmentAreSerialized(t *testing.T) {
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
	vault, device := "e8000000-0000-4000-8000-000000000006", "e9000000-0000-4000-8000-000000000017"
	token := make([]byte, 32)
	token[0] = 92
	token[1] = 0xfa
	s := Store{DB: pool}
	if err = s.Bootstrap(ctx, vault, device, token); err != nil {
		t.Fatal(err)
	}
	if err = s.SetFolderCapability(ctx, vault, device, true); err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(2)
	var enableErr, enrollErr error
	go func() {
		defer wg.Done()
		<-start
		_, enableErr = pool.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, vault)
	}()
	go func() {
		defer wg.Done()
		<-start
		_, enrollErr = pool.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES('e9000000-0000-4000-8000-000000000018',$1,decode(repeat('89',32),'hex'))`, vault)
	}()
	close(start)
	wg.Wait()
	if (enableErr == nil) == (enrollErr == nil) {
		t.Fatalf("exactly one must succeed: enable=%v enroll=%v", enableErr, enrollErr)
	}
	var unsafe bool
	if err = pool.QueryRow(ctx, `SELECT folder_v4_enabled AND EXISTS(SELECT 1 FROM devices WHERE vault_id=$1 AND revoked_at IS NULL AND folder_v4_supported IS DISTINCT FROM true) FROM vaults WHERE id=$1`, vault).Scan(&unsafe); err != nil || unsafe {
		t.Fatalf("unsafe fence state: %v", err)
	}
}

func TestFolderActivationSeesEnrollmentCommittedWhileWaiting(t *testing.T) {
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
	vault, device := "e8000000-0000-4000-8000-000000000007", "e9000000-0000-4000-8000-000000000019"
	token := make([]byte, 32)
	token[0], token[1] = 93, 0xfa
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
	if _, err = tx.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES('e9000000-0000-4000-8000-000000000020',$1,decode(repeat('8a',32),'hex'))`, vault); err != nil {
		t.Fatal(err)
	}
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	pid := conn.Conn().PgConn().PID()
	result := make(chan error, 1)
	go func() {
		_, err := conn.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, vault)
		result <- err
	}()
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
			t.Fatalf("activation returned before enrollment: %v", err)
		case <-ctx.Done():
			t.Fatal("activation did not wait")
		case <-time.After(5 * time.Millisecond):
		}
	}
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err = <-result; err == nil {
		t.Fatal("activation ignored concurrently committed unsupported device")
	}
}

func TestFolderEnrollmentSeesActivationCommittedWhileWaiting(t *testing.T) {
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
	vault, device := "e8000000-0000-4000-8000-000000000008", "e9000000-0000-4000-8000-000000000021"
	token := make([]byte, 32)
	token[0], token[1] = 94, 0xfa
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
	go func() {
		_, err := conn.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES('e9000000-0000-4000-8000-000000000022',$1,decode(repeat('8b',32),'hex'))`, vault)
		result <- err
	}()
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
			t.Fatalf("enrollment returned before activation: %v", err)
		case <-ctx.Done():
			t.Fatal("enrollment did not wait")
		case <-time.After(5 * time.Millisecond):
		}
	}
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err = <-result; err == nil {
		t.Fatal("enrollment ignored concurrently committed activation")
	}
}
