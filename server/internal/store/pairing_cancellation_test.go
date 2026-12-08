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

func TestPairingCancellationSerializesWithRedemption(t *testing.T) {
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
	vault, issuer := "e8000000-0000-4000-8000-000000000004", "e9000000-0000-4000-8000-000000000011"
	owner, token, wrong := make([]byte, 32), make([]byte, 32), make([]byte, 32)
	owner[0], token[0], wrong[0] = 31, 32, 33
	if err = s.Bootstrap(ctx, vault, issuer, owner); err != nil {
		t.Fatal(err)
	}
	issue := func() []byte {
		t.Helper()
		code, err := s.IssuePairing(ctx, vault, issuer)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { clear(code) })
		return code
	}
	device := "e9000000-0000-4000-8000-000000000012"
	code := issue()
	if err = s.CancelPairingRetryable(ctx, code, device, token); err != nil {
		t.Fatal(err)
	}
	if err = s.CancelPairingRetryable(ctx, code, device, token); err != nil {
		t.Fatalf("retry cancellation: %v", err)
	}
	if err = s.CancelPairingRetryable(ctx, code, device, wrong); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("wrong credential: %v", err)
	}
	if err = s.CancelPairingRetryable(ctx, code, "e9000000-0000-4000-8000-000000000013", token); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("wrong identity: %v", err)
	}
	if _, err = s.RedeemPairingRetryable(ctx, code, device, token); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("cancelled invitation redeemed: %v", err)
	}
	if _, err = s.RedeemPairing(ctx, code); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("legacy redemption accepted cancelled invitation: %v", err)
	}
	if _, err = pool.Exec(ctx, `UPDATE pairing_codes SET cancellation_hash=NULL WHERE vault_id=$1 AND cancellation_hash IS NOT NULL`, vault); err == nil {
		t.Fatal("cancellation receipt changed")
	}
	code = issue()
	if _, err = s.RedeemPairingRetryable(ctx, code, device, token); err != nil {
		t.Fatal(err)
	}
	if err = s.CancelPairingRetryable(ctx, code, device, token); !errors.Is(err, ErrConflict) {
		t.Fatalf("redeemed pairing cancelled: %v", err)
	}
	legacy := issue()
	if _, err = s.RedeemPairing(ctx, legacy); err != nil {
		t.Fatal(err)
	}
	if err = s.CancelPairingRetryable(ctx, legacy, device, token); !errors.Is(err, ErrConflict) {
		t.Fatalf("legacy redemption mistaken for cancellation: %v", err)
	}
	raceCode := issue()
	raceDevice := "e9000000-0000-4000-8000-000000000014"
	raceToken := make([]byte, 32)
	raceToken[0] = 34
	start := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(2)
	var cancelErr, redeemErr error
	go func() {
		defer wg.Done()
		<-start
		cancelErr = s.CancelPairingRetryable(ctx, raceCode, raceDevice, raceToken)
	}()
	go func() {
		defer wg.Done()
		<-start
		_, redeemErr = s.RedeemPairingRetryable(ctx, raceCode, raceDevice, raceToken)
	}()
	close(start)
	wg.Wait()
	if cancelErr == nil && errors.Is(redeemErr, ErrUnauthorized) {
		if err = s.CancelPairingRetryable(ctx, raceCode, raceDevice, raceToken); err != nil {
			t.Fatalf("winning cancellation retry: %v", err)
		}
	} else if redeemErr == nil && errors.Is(cancelErr, ErrConflict) {
		if _, err = s.RedeemPairingRetryable(ctx, raceCode, raceDevice, raceToken); err != nil {
			t.Fatalf("winning redemption retry: %v", err)
		}
	} else {
		t.Fatalf("unexpected race result: cancel=%v redeem=%v", cancelErr, redeemErr)
	}
	expired := issue()
	hash := sha256.Sum256(expired)
	if _, err = pool.Exec(ctx, `UPDATE pairing_codes SET expires_at=clock_timestamp()-interval '1 minute' WHERE code_hash=$1`, hash[:]); err != nil {
		t.Fatal(err)
	}
	if err = s.Revoke(ctx, vault, issuer); err != nil {
		t.Fatal(err)
	}
	if err = s.CancelPairingRetryable(ctx, expired, device, token); err != nil {
		t.Fatalf("expired invitation from revoked issuer: %v", err)
	}
	if err = s.CancelPairingRetryable(ctx, expired, device, token); err != nil {
		t.Fatalf("expired cancellation replay: %v", err)
	}
}
