package store

import (
	"context"
	"crypto/rand"
	"errors"
	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/migrations"
	"os"
	"testing"
	"time"
)

func TestGuardedRevocationKeepsCredentialAndVaultScoped(t *testing.T) {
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
	s := Store{DB: pool}
	vault := "b9100000-0000-4000-8000-000000000001"
	owner := "b9200000-0000-4000-8000-000000000001"
	token := make([]byte, 32)
	if _, err = rand.Read(token); err != nil {
		t.Fatal(err)
	}
	if err = s.Bootstrap(ctx, vault, owner, token); err != nil {
		t.Fatal(err)
	}
	code, err := s.IssuePairing(ctx, vault, owner)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(code)
	target, err := s.RedeemPairing(ctx, code)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(target.Token)
	var before, after int
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM pairing_codes WHERE vault_id=$1`, vault).Scan(&before); err != nil {
		t.Fatal(err)
	}
	if issued, err := s.IssuePairingWithCredential(ctx, vault, owner, target.Token); !errors.Is(err, ErrUnauthorized) {
		clear(issued)
		t.Fatal("mismatched invitation issuer accepted")
	}
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM pairing_codes WHERE vault_id=$1`, vault).Scan(&after); err != nil || before != after {
		t.Fatal("rejected issuer created an invitation")
	}
	if issued, err := s.IssuePairingWithCredential(ctx, vault, owner, token); err != nil {
		t.Fatal(err)
	} else {
		clear(issued)
	}
	for _, tc := range []struct {
		actor, target string
		token         []byte
	}{
		{owner, owner, token}, {owner, target.DeviceID, target.Token}, {target.DeviceID, target.DeviceID, target.Token}, {"b9200000-0000-4000-8000-000000000099", target.DeviceID, token},
	} {
		if err = s.RevokeWithCredential(ctx, vault, tc.actor, tc.target, tc.token); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("unsafe revocation accepted: %v", err)
		}
		if _, err = s.Authenticate(ctx, vault, target.Token); err != nil {
			t.Fatal("target changed on rejected request")
		}
	}
	otherVault := "b9100000-0000-4000-8000-000000000002"
	otherOwner := "b9200000-0000-4000-8000-000000000002"
	otherToken := make([]byte, 32)
	if _, err = rand.Read(otherToken); err != nil {
		t.Fatal(err)
	}
	if err = s.Bootstrap(ctx, otherVault, otherOwner, otherToken); err != nil {
		t.Fatal(err)
	}
	if err = s.RevokeWithCredential(ctx, otherVault, owner, otherOwner, token); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("cross-vault request accepted: %v", err)
	}
	if err = s.RevokeWithCredential(ctx, vault, owner, target.DeviceID, token); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Authenticate(ctx, vault, target.Token); !errors.Is(err, ErrUnauthorized) {
		t.Fatal("target still active")
	}
	if _, err = s.Authenticate(ctx, vault, token); err != nil {
		t.Fatal("owner changed")
	}
	if _, err = s.Authenticate(ctx, otherVault, otherToken); err != nil {
		t.Fatal("other vault changed")
	}
	if err = s.RevokeWithCredential(ctx, vault, target.DeviceID, owner, target.Token); !errors.Is(err, ErrUnauthorized) {
		t.Fatal("revoked administrator accepted")
	}
}

func TestGuardedRevocationWaitsForAdministratorRevocation(t *testing.T) {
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
	s := Store{DB: pool}
	vault := "b9300000-0000-4000-8000-000000000001"
	owner := "b9400000-0000-4000-8000-000000000001"
	token := make([]byte, 32)
	if _, err = rand.Read(token); err != nil {
		t.Fatal(err)
	}
	if err = s.Bootstrap(ctx, vault, owner, token); err != nil {
		t.Fatal(err)
	}
	code, err := s.IssuePairing(ctx, vault, owner)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(code)
	target, err := s.RedeemPairing(ctx, code)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(target.Token)
	gate := gatedCommitDB{pool: pool, ready: make(chan struct{}), release: make(chan struct{})}
	defer func() {
		select {
		case <-gate.release:
		default:
			close(gate.release)
		}
	}()
	first := make(chan error, 1)
	go func() { first <- (Store{DB: gate}).Revoke(ctx, vault, owner) }()
	select {
	case <-gate.ready:
	case err := <-first:
		t.Fatalf("admin revoke failed: %v", err)
	case <-ctx.Done():
		t.Fatal("admin revoke did not reach commit")
	}
	second := make(chan error, 1)
	go func() { second <- s.RevokeWithCredential(ctx, vault, owner, target.DeviceID, token) }()
	invitation := make(chan error, 1)
	go func() {
		code, err := s.IssuePairingWithCredential(ctx, vault, owner, token)
		clear(code)
		invitation <- err
	}()
	select {
	case err := <-second:
		t.Fatalf("guarded revoke did not wait: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	close(gate.release)
	if err = <-first; err != nil {
		t.Fatal(err)
	}
	if err = <-second; !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked administrator accepted: %v", err)
	}
	if err = <-invitation; !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked invitation issuer accepted: %v", err)
	}
	if _, err = s.Authenticate(ctx, vault, target.Token); err != nil {
		t.Fatal("target changed")
	}
}
