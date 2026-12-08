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

func TestFolderCompatiblePairingBindsProtocolAndRespectsFence(t *testing.T) {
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
	vault, issuer := "e8000000-0000-4000-8000-000000000010", "e9000000-0000-4000-8000-000000000024"
	owner, token := make([]byte, 32), make([]byte, 32)
	owner[0], owner[1], token[0], token[1] = 96, 0xfa, 97, 0xfa
	s := Store{DB: pool}
	if err = s.Bootstrap(ctx, vault, issuer, owner); err != nil {
		t.Fatal(err)
	}
	if err = s.SetFolderCapability(ctx, vault, issuer, true); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, vault); err != nil {
		t.Fatal(err)
	}
	code, err := s.IssuePairing(ctx, vault, issuer)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(code)
	device := "e9000000-0000-4000-8000-000000000025"
	if _, err = s.RedeemPairingRetryable(ctx, code, device, token); err == nil {
		t.Fatal("old protocol entered enabled vault")
	}
	hash := sha256.Sum256(code)
	var consumed bool
	if err = pool.QueryRow(ctx, `SELECT consumed_at IS NOT NULL FROM pairing_codes WHERE code_hash=$1`, hash[:]).Scan(&consumed); err != nil || consumed {
		t.Fatalf("failed enrollment consumed invitation: %v", err)
	}
	for i := 0; i < 2; i++ {
		result, err := s.RedeemPairingWithFolderSupport(ctx, code, device, token)
		if err != nil || result.VaultID != vault || result.DeviceID != device {
			t.Fatalf("compatible attempt %d: %v", i, err)
		}
	}
	if _, err = s.RedeemPairingRetryable(ctx, code, device, token); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("protocol-changing replay accepted: %v", err)
	}
	if _, err = pool.Exec(ctx, `UPDATE pairing_codes SET redeemed_folder_v4=NULL WHERE code_hash=$1`, hash[:]); err == nil {
		t.Fatal("consumed capability binding changed")
	}
	if err = s.Revoke(ctx, vault, device); err != nil {
		t.Fatal(err)
	}
	if _, err = s.RedeemPairingWithFolderSupport(ctx, code, device, token); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked replay: %v", err)
	}
}

func TestLegacyPairingCannotBecomeFolderCompatibleOnReplay(t *testing.T) {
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
	vault, issuer := "e8000000-0000-4000-8000-000000000011", "e9000000-0000-4000-8000-000000000026"
	owner, token := make([]byte, 32), make([]byte, 32)
	owner[0], owner[1], token[0], token[1] = 98, 0xfa, 99, 0xfa
	s := Store{DB: pool}
	if err = s.Bootstrap(ctx, vault, issuer, owner); err != nil {
		t.Fatal(err)
	}
	code, err := s.IssuePairing(ctx, vault, issuer)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(code)
	device := "e9000000-0000-4000-8000-000000000027"
	if _, err = s.RedeemPairingRetryable(ctx, code, device, token); err != nil {
		t.Fatal(err)
	}
	if err = s.SetFolderCapability(ctx, vault, device, true); err != nil {
		t.Fatal(err)
	}
	if _, err = s.RedeemPairingWithFolderSupport(ctx, code, device, token); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("old receipt was upgraded: %v", err)
	}
	if _, err = s.RedeemPairingRetryable(ctx, code, device, token); err != nil {
		t.Fatalf("original retry failed: %v", err)
	}
	newCode, err := s.IssuePairing(ctx, vault, issuer)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(newCode)
	newDevice := "e9000000-0000-4000-8000-000000000029"
	newToken := make([]byte, 32)
	newToken[0], newToken[1] = 101, 0xfa
	if _, err = s.RedeemPairingWithFolderSupport(ctx, newCode, newDevice, newToken); err != nil {
		t.Fatal(err)
	}
	if err = s.SetFolderCapability(ctx, vault, newDevice, false); err != nil {
		t.Fatal(err)
	}
	if _, err = s.RedeemPairingWithFolderSupport(ctx, newCode, newDevice, newToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("downgraded capability replay accepted: %v", err)
	}
	if err = s.SetFolderCapability(ctx, vault, newDevice, true); err != nil {
		t.Fatal(err)
	}
	if _, err = s.RedeemPairingWithFolderSupport(ctx, newCode, newDevice, newToken); err != nil {
		t.Fatalf("restored declaration replay: %v", err)
	}
	raceCode, err := s.IssuePairing(ctx, vault, issuer)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(raceCode)
	raceDevice := "e9000000-0000-4000-8000-000000000028"
	raceToken := make([]byte, 32)
	raceToken[0], raceToken[1] = 100, 0xfa
	start := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(2)
	var legacyErr, folderErr error
	go func() {
		defer wg.Done()
		<-start
		_, legacyErr = s.RedeemPairingRetryable(ctx, raceCode, raceDevice, raceToken)
	}()
	go func() {
		defer wg.Done()
		<-start
		_, folderErr = s.RedeemPairingWithFolderSupport(ctx, raceCode, raceDevice, raceToken)
	}()
	close(start)
	wg.Wait()
	if !((legacyErr == nil && errors.Is(folderErr, ErrUnauthorized)) || (folderErr == nil && errors.Is(legacyErr, ErrUnauthorized))) {
		t.Fatalf("protocol race: legacy=%v folder=%v", legacyErr, folderErr)
	}
}
