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

func TestRetryablePairingBindsCredentialAndPreservesRevocation(t *testing.T) {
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
	vault, issuer := "e8000000-0000-4000-8000-000000000001", "e9000000-0000-4000-8000-000000000001"
	ownerToken, token := make([]byte, 32), make([]byte, 32)
	ownerToken[0] = 1
	token[0] = 2
	s := Store{DB: pool}
	if err = s.Bootstrap(ctx, vault, issuer, ownerToken); err != nil {
		t.Fatal(err)
	}
	code, err := s.IssuePairing(ctx, vault, issuer)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(code)
	device := "e9000000-0000-4000-8000-000000000002"
	for i := 0; i < 2; i++ {
		result, err := s.RedeemPairingRetryable(ctx, code, device, token)
		if err != nil || result.VaultID != vault || result.DeviceID != device || result.Token != nil {
			t.Fatalf("matching redemption %d failed: %v", i, err)
		}
	}
	wrong := make([]byte, 32)
	wrong[0] = 3
	for _, input := range []struct {
		id    string
		token []byte
	}{{device, wrong}, {"e9000000-0000-4000-8000-000000000003", token}} {
		if _, err = s.RedeemPairingRetryable(ctx, code, input.id, input.token); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("different retry accepted: %v", err)
		}
	}
	hash := sha256.Sum256(code)
	if _, err = pool.Exec(ctx, `UPDATE pairing_codes SET redeemed_device_id=NULL WHERE code_hash=$1`, hash[:]); err == nil {
		t.Fatal("consumed binding changed")
	}
	// Expiry prevents a new redemption, but not an exact replay of an active,
	// already-created device. Revocation always prevents replay.
	if _, err = pool.Exec(ctx, `UPDATE pairing_codes SET expires_at=clock_timestamp()-interval '1 minute' WHERE code_hash=$1`, hash[:]); err != nil {
		t.Fatal(err)
	}
	if _, err = s.RedeemPairingRetryable(ctx, code, device, token); err != nil {
		t.Fatalf("active replay after expiry: %v", err)
	}
	if err = s.Revoke(ctx, vault, device); err != nil {
		t.Fatal(err)
	}
	if _, err = s.RedeemPairingRetryable(ctx, code, device, token); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked replay accepted: %v", err)
	}
}

func TestRetryablePairingConcurrentRequestsCreateOneDevice(t *testing.T) {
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
	vault, issuer := "e8000000-0000-4000-8000-000000000002", "e9000000-0000-4000-8000-000000000004"
	s := Store{DB: pool}
	owner := make([]byte, 32)
	owner[0] = 5
	if err = s.Bootstrap(ctx, vault, issuer, owner); err != nil {
		t.Fatal(err)
	}
	code, err := s.IssuePairing(ctx, vault, issuer)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(code)
	ids := []string{"e9000000-0000-4000-8000-000000000005", "e9000000-0000-4000-8000-000000000006"}
	tokens := [][]byte{make([]byte, 32), make([]byte, 32)}
	tokens[0][0] = 6
	tokens[1][0] = 7
	start := make(chan struct{})
	results := make([]error, 2)
	var wg sync.WaitGroup
	for i := range ids {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			_, results[i] = s.RedeemPairingRetryable(ctx, code, ids[i], tokens[i])
		}(i)
	}
	close(start)
	wg.Wait()
	winner := -1
	for i, result := range results {
		if result == nil {
			if winner != -1 {
				t.Fatal("two pairings succeeded")
			}
			winner = i
		} else if !errors.Is(result, ErrUnauthorized) {
			t.Fatalf("unexpected race error: %v", result)
		}
	}
	if winner < 0 {
		t.Fatal("no pairing succeeded")
	}
	if _, err = s.RedeemPairingRetryable(ctx, code, ids[winner], tokens[winner]); err != nil {
		t.Fatalf("winning retry failed: %v", err)
	}
	var count int
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM devices WHERE vault_id=$1`, vault).Scan(&count); err != nil || count != 2 {
		t.Fatalf("device count %d: %v", count, err)
	}
	// An uncertain client may retry before the first request has returned.
	// Both identical calls must confirm one and the same committed device.
	secondCode, err := s.IssuePairing(ctx, vault, issuer)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(secondCode)
	secondID := "e9000000-0000-4000-8000-000000000010"
	secondToken := make([]byte, 32)
	secondToken[0] = 8
	start = make(chan struct{})
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			_, results[i] = s.RedeemPairingRetryable(ctx, secondCode, secondID, secondToken)
		}(i)
	}
	close(start)
	wg.Wait()
	for _, result := range results {
		if result != nil {
			t.Fatalf("identical concurrent retry failed: %v", result)
		}
	}
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM devices WHERE vault_id=$1`, vault).Scan(&count); err != nil || count != 3 {
		t.Fatalf("device count after identical retries %d: %v", count, err)
	}
}

func TestRetryablePairingRejectsUnsafeFirstRedemptions(t *testing.T) {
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
	s := Store{DB: pool}
	vault, issuer := "e8000000-0000-4000-8000-000000000003", "e9000000-0000-4000-8000-000000000007"
	owner, token := make([]byte, 32), make([]byte, 32)
	owner[0], token[0] = 11, 12
	if err = s.Bootstrap(ctx, vault, issuer, owner); err != nil {
		t.Fatal(err)
	}
	device := "e9000000-0000-4000-8000-000000000008"
	issue := func() []byte {
		t.Helper()
		code, err := s.IssuePairing(ctx, vault, issuer)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { clear(code) })
		return code
	}
	expired := issue()
	hash := sha256.Sum256(expired)
	if _, err = pool.Exec(ctx, `UPDATE pairing_codes SET expires_at=clock_timestamp()-interval '1 minute' WHERE code_hash=$1`, hash[:]); err != nil {
		t.Fatal(err)
	}
	if _, err = s.RedeemPairingRetryable(ctx, expired, device, token); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expired first redemption: %v", err)
	}
	legacy := issue()
	if _, err = s.RedeemPairing(ctx, legacy); err != nil {
		t.Fatal(err)
	}
	if _, err = s.RedeemPairingRetryable(ctx, legacy, device, token); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("legacy redemption became retryable: %v", err)
	}
	collision := issue()
	if _, err = s.RedeemPairingRetryable(ctx, collision, issuer, token); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("existing identity accepted: %v", err)
	}
	if _, err = s.RedeemPairingRetryable(ctx, collision, device, token); err != nil {
		t.Fatalf("collision consumed invitation: %v", err)
	}
	pending := issue()
	if err = s.Revoke(ctx, vault, issuer); err != nil {
		t.Fatal(err)
	}
	if _, err = s.RedeemPairingRetryable(ctx, pending, "e9000000-0000-4000-8000-000000000009", token); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked issuer accepted: %v", err)
	}
	if _, err = s.RedeemPairingRetryable(ctx, collision, device, token); err != nil {
		t.Fatalf("active device replay after issuer revocation: %v", err)
	}
	var count int
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM devices WHERE vault_id=$1`, vault).Scan(&count); err != nil || count != 3 {
		t.Fatalf("unexpected device count %d: %v", count, err)
	}
}
