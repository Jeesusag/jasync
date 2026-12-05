package store

import (
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestPostgresConcurrentWrites(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set JASYNC_TEST_DATABASE_URL to an isolated, disposable PostgreSQL database")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	schema, err := os.ReadFile("../../migrations/001_initial.sql")
	if err != nil {
		t.Fatal(err)
	}
	// The caller must provide an isolated empty database; this test never drops data.
	if _, err = conn.Exec(ctx, string(schema)); err != nil {
		t.Fatal(err)
	}
	vault := "10000000-0000-4000-8000-000000000001"
	device := "20000000-0000-4000-8000-000000000001"
	file := "30000000-0000-4000-8000-000000000001"
	if _, err = conn.Exec(ctx, `INSERT INTO vaults(id) VALUES($1)`, vault); err != nil {
		t.Fatal(err)
	}
	token := make([]byte, 32)
	token[0] = 42
	hash := sha256.Sum256(token)
	if _, err = conn.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES($1,$2,$3)`, device, vault, hash[:]); err != nil {
		t.Fatal(err)
	}
	a := Operation{VaultID: vault, DeviceID: device, ID: "40000000-0000-4000-8000-000000000001", FileID: file, Kind: "put", ProtocolVersion: 1, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
	store := Store{DB: conn}
	if got, err := store.Authenticate(ctx, vault, token); err != nil || got != device {
		t.Fatalf("authenticate: %s %v", got, err)
	}
	wrong := make([]byte, 32)
	if _, err := store.Authenticate(ctx, vault, wrong); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("invalid token: %v", err)
	}
	first, err := store.Apply(ctx, a)
	if err != nil || first != 1 {
		t.Fatalf("first: %d %v", first, err)
	}
	if got, err := store.Apply(ctx, a); err != nil || got != first {
		t.Fatalf("retry: %d %v", got, err)
	}
	a.Ciphertext[0] = 1
	if _, err := store.Apply(ctx, a); !errors.Is(err, ErrOperationReuse) {
		t.Fatalf("reuse: %v", err)
	}
	a.Ciphertext[0] = 0
	connections := make([]*pgx.Conn, 2)
	for i := range connections {
		connections[i], err = pgx.Connect(ctx, url)
		if err != nil {
			t.Fatal(err)
		}
		defer connections[i].Close(ctx)
	}
	var wg sync.WaitGroup
	outcomes := make(chan error, 2)
	for i := range connections {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			op := a
			op.Base = first
			op.ID = []string{"40000000-0000-4000-8000-000000000002", "40000000-0000-4000-8000-000000000003"}[i]
			_, err := (Store{DB: connections[i]}).Apply(ctx, op)
			outcomes <- err
		}(i)
	}
	wg.Wait()
	close(outcomes)
	successes, conflicts := 0, 0
	for err := range outcomes {
		if err == nil {
			successes++
		} else if errors.Is(err, ErrConflict) {
			conflicts++
		} else {
			t.Fatal(err)
		}
	}
	if successes != 1 || conflicts != 1 {
		t.Fatalf("successes=%d conflicts=%d", successes, conflicts)
	}
	code, err := store.IssuePairing(ctx, vault, device)
	if err != nil {
		t.Fatal(err)
	}
	var pairingWG sync.WaitGroup
	pairResults := make(chan error, 2)
	for i := range connections {
		pairingWG.Add(1)
		go func(i int) {
			defer pairingWG.Done()
			_, err := (Store{DB: connections[i]}).RedeemPairing(ctx, code)
			pairResults <- err
		}(i)
	}
	pairingWG.Wait()
	close(pairResults)
	successes, conflicts = 0, 0
	for err := range pairResults {
		if err == nil {
			successes++
		} else if errors.Is(err, ErrUnauthorized) {
			conflicts++
		} else {
			t.Fatal(err)
		}
	}
	if successes != 1 || conflicts != 1 {
		t.Fatalf("pairing successes=%d rejections=%d", successes, conflicts)
	}
	expired, err := store.IssuePairing(ctx, vault, device)
	if err != nil {
		t.Fatal(err)
	}
	expiredHash := sha256.Sum256(expired)
	if _, err = conn.Exec(ctx, `UPDATE pairing_codes SET expires_at=clock_timestamp()-interval '1 second' WHERE code_hash=$1`, expiredHash[:]); err != nil {
		t.Fatal(err)
	}
	if _, err = store.RedeemPairing(ctx, expired); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expired code: %v", err)
	}
	revokedIssuerCode, err := store.IssuePairing(ctx, vault, device)
	if err != nil {
		t.Fatal(err)
	}
	changes, err := store.Changes(ctx, vault, device, 0, 1)
	if err != nil || len(changes) != 1 || changes[0].Cursor != 1 {
		t.Fatalf("first page: %+v %v", changes, err)
	}
	changes, err = store.Changes(ctx, vault, device, 1, 1)
	if err != nil || len(changes) != 1 || changes[0].Cursor != 2 {
		t.Fatalf("second page: %+v %v", changes, err)
	}
	if err := store.Revoke(ctx, vault, device); err != nil {
		t.Fatal(err)
	}
	if _, err = store.RedeemPairing(ctx, revokedIssuerCode); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked issuer: %v", err)
	}
	if _, err := store.Apply(ctx, a); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked retry: %v", err)
	}
	if _, err := store.Changes(ctx, vault, device, 0, 1); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked read: %v", err)
	}
}
