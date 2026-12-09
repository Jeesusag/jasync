package store

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/argon2"
	"jasync/server/migrations"
)

func TestDisableAndRecoverVaultAccess(t *testing.T) {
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
	vaults := []string{"af000000-0000-4000-8000-000000000001", "af000000-0000-4000-8000-000000000002"}
	devices := []string{"ae000000-0000-4000-8000-000000000001", "ae000000-0000-4000-8000-000000000002"}
	tokens := [][]byte{bytes.Repeat([]byte{1}, 32), bytes.Repeat([]byte{2}, 32)}
	for i := range vaults {
		if err = s.Bootstrap(ctx, vaults[i], devices[i], tokens[i]); err != nil {
			t.Fatal(err)
		}
	}
	code, err := s.IssuePairing(ctx, vaults[0], devices[0])
	if err != nil {
		t.Fatal(err)
	}
	defer clear(code)
	secondID := "ae000000-0000-4000-8000-000000000003"
	secondToken := bytes.Repeat([]byte{3}, 32)
	if _, err = s.RedeemPairingRetryable(ctx, code, secondID, secondToken); err != nil {
		t.Fatal(err)
	}
	pendingCode, err := s.IssuePairing(ctx, vaults[0], devices[0])
	if err != nil {
		t.Fatal(err)
	}
	defer clear(pendingCode)
	// Synthetic recovery code and plaintext are confined to this disposable test.
	recoveryCode, vaultKey := bytes.Repeat([]byte{4}, 32), bytes.Repeat([]byte{5}, 32)
	salt, recoveryNonce := bytes.Repeat([]byte{6}, 16), bytes.Repeat([]byte{7}, 12)
	derived := argon2.IDKey(recoveryCode, salt, 3, 65536, 1, 32)
	block, err := aes.NewCipher(derived)
	if err != nil {
		t.Fatal(err)
	}
	wrap, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	recoveryAAD, err := json.Marshal([]any{"jasync-recovery", 1, vaults[0], RecoveryKDF, base64.RawURLEncoding.EncodeToString(salt)})
	if err != nil {
		t.Fatal(err)
	}
	envelope := RecoveryEnvelope{Version: 1, KDF: RecoveryKDF, Salt: salt, Nonce: recoveryNonce, Ciphertext: wrap.Seal(nil, recoveryNonce, vaultKey, recoveryAAD)}
	if err = s.SetRecovery(ctx, vaults[0], devices[0], envelope); err != nil {
		t.Fatal(err)
	}
	op := Operation{VaultID: vaults[0], DeviceID: devices[0], ID: "ad000000-0000-4000-8000-000000000001", FileID: "ac000000-0000-4000-8000-000000000001", Kind: "put", ProtocolVersion: 1, Nonce: bytes.Repeat([]byte{8}, 12)}
	revisionAAD, err := json.Marshal([]any{"jasync-envelope", 1, op.VaultID, op.FileID, op.ID, "0", op.Kind})
	if err != nil {
		t.Fatal(err)
	}
	revisionBlock, err := aes.NewCipher(vaultKey)
	if err != nil {
		t.Fatal(err)
	}
	revisionCipher, err := cipher.NewGCM(revisionBlock)
	if err != nil {
		t.Fatal(err)
	}
	plaintext := []byte(`{"path":"synthetic.md","content":"example"}`)
	op.Ciphertext = revisionCipher.Seal(nil, op.Nonce, plaintext, revisionAAD)
	if _, err = s.Apply(ctx, op); err != nil {
		t.Fatal(err)
	}
	newID := "ae000000-0000-4000-8000-000000000004"
	newToken := bytes.Repeat([]byte{8}, 32)
	if err = s.RecoverVaultAccess(ctx, vaults[0], newID, newToken); !errors.Is(err, ErrConflict) {
		t.Fatalf("recovery with active devices: %v", err)
	}
	disableID := "ab000000-0000-4000-8000-000000000001"
	for i := 0; i < 2; i++ {
		if err = s.DisableVaultAccess(ctx, vaults[0], disableID); err != nil {
			t.Fatal(err)
		}
	}
	for _, statement := range []string{`UPDATE vault_access_disables SET vault_id=vault_id`, `DELETE FROM vault_access_disables`, `TRUNCATE vault_access_disables`} {
		if _, err = pool.Exec(ctx, statement); err == nil {
			t.Fatalf("receipt history was mutable: %s", statement)
		}
	}
	if _, err = pool.Exec(ctx, `ALTER TABLE vault_access_disables DISABLE TRIGGER jasync_immutable_vault_access_disables`); err != nil {
		t.Fatal(err)
	}
	defer pool.Exec(context.Background(), `ALTER TABLE vault_access_disables ENABLE TRIGGER jasync_immutable_vault_access_disables`)
	if err = s.DisableVaultAccess(ctx, vaults[1], "ab000000-0000-4000-8000-000000000099"); err == nil {
		t.Fatal("disable accepted missing receipt protection")
	}
	if _, err = s.Authenticate(ctx, vaults[1], tokens[1]); err != nil {
		t.Fatal("unsafe disable changed another vault")
	}
	if _, err = pool.Exec(ctx, `ALTER TABLE vault_access_disables ENABLE TRIGGER jasync_immutable_vault_access_disables`); err != nil {
		t.Fatal(err)
	}
	for _, token := range [][]byte{tokens[0], secondToken} {
		if _, err = s.Authenticate(ctx, vaults[0], token); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("revoked device: %v", err)
		}
	}
	if _, err = s.RedeemPairingRetryable(ctx, pendingCode, newID, newToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("old invitation: %v", err)
	}
	if _, err = s.RedeemPairingRetryable(ctx, code, secondID, secondToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked pairing replay: %v", err)
	}
	if _, err = s.Authenticate(ctx, vaults[1], tokens[1]); err != nil {
		t.Fatalf("other vault affected: %v", err)
	}
	if err = s.RecoverVaultAccess(ctx, vaults[0], newID, newToken); err != nil {
		t.Fatal(err)
	}
	if err = s.DisableVaultAccess(ctx, vaults[0], disableID); err != nil {
		t.Fatalf("disable replay: %v", err)
	}
	if _, err = s.Authenticate(ctx, vaults[0], newToken); err != nil {
		t.Fatalf("disable replay revoked recovered device: %v", err)
	}
	if err = s.DisableVaultAccess(ctx, vaults[1], disableID); !errors.Is(err, ErrConflict) {
		t.Fatalf("reused operation on other vault: %v", err)
	}
	if _, err = s.Authenticate(ctx, vaults[1], tokens[1]); err != nil {
		t.Fatalf("cross-vault retry changed access: %v", err)
	}
	if err = s.RecoverVaultAccess(ctx, vaults[0], newID, newToken); err != nil {
		t.Fatalf("matching recovery replay: %v", err)
	}
	if err = s.RecoverVaultAccess(ctx, vaults[0], newID, bytes.Repeat([]byte{99}, 32)); !errors.Is(err, ErrConflict) {
		t.Fatalf("different recovery credential: %v", err)
	}
	if _, err = s.Authenticate(ctx, vaults[0], newToken); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetRecovery(ctx, vaults[0], newID)
	if err != nil || !bytes.Equal(got.Ciphertext, envelope.Ciphertext) {
		t.Fatalf("recovery envelope: %v", err)
	}
	recoveredAAD, err := json.Marshal([]any{"jasync-recovery", 1, vaults[0], got.KDF, base64.RawURLEncoding.EncodeToString(got.Salt)})
	if err != nil {
		t.Fatal(err)
	}
	recoveredBlock, err := aes.NewCipher(argon2.IDKey(recoveryCode, got.Salt, 3, 65536, 1, 32))
	if err != nil {
		t.Fatal(err)
	}
	recoveredWrap, err := cipher.NewGCM(recoveredBlock)
	if err != nil {
		t.Fatal(err)
	}
	unwrapped, err := recoveredWrap.Open(nil, got.Nonce, got.Ciphertext, recoveredAAD)
	if err != nil || !bytes.Equal(unwrapped, vaultKey) {
		t.Fatalf("recovery key unavailable: %v", err)
	}
	changes, err := s.Changes(ctx, vaults[0], newID, 0, 10)
	if err != nil || len(changes) != 1 || !bytes.Equal(changes[0].Ciphertext, op.Ciphertext) {
		t.Fatalf("retained history: %v", err)
	}
	block, err = aes.NewCipher(unwrapped)
	if err != nil {
		t.Fatal(err)
	}
	recoveredCipher, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	opened, err := recoveredCipher.Open(nil, changes[0].Nonce, changes[0].Ciphertext, revisionAAD)
	if err != nil || !bytes.Equal(opened, plaintext) {
		t.Fatalf("retained ciphertext unavailable: %v", err)
	}
	if _, err = s.Authenticate(ctx, vaults[0], tokens[0]); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("old credential reactivated: %v", err)
	}
	if _, err = s.RedeemPairingRetryable(ctx, pendingCode, "ae000000-0000-4000-8000-000000000005", bytes.Repeat([]byte{9}, 32)); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("old issuer invitation revived: %v", err)
	}
	if err = s.RecoverVaultAccess(ctx, vaults[0], "ae000000-0000-4000-8000-000000000006", bytes.Repeat([]byte{10}, 32)); !errors.Is(err, ErrConflict) {
		t.Fatalf("second recovery: %v", err)
	}
	if err = s.DisableVaultAccess(ctx, vaults[1], "ab000000-0000-4000-8000-000000000002"); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	results := make([]error, 2)
	start := make(chan struct{})
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			ids := []string{"ae000000-0000-4000-8000-000000000007", "ae000000-0000-4000-8000-000000000008"}
			results[i] = s.RecoverVaultAccess(ctx, vaults[1], ids[i], bytes.Repeat([]byte{byte(11 + i)}, 32))
		}(i)
	}
	close(start)
	wg.Wait()
	if !((results[0] == nil && errors.Is(results[1], ErrConflict)) || (results[1] == nil && errors.Is(results[0], ErrConflict))) {
		t.Fatalf("concurrent recovery results: %v", results)
	}
	winner := 0
	if results[1] == nil {
		winner = 1
	}
	ids := []string{"ae000000-0000-4000-8000-000000000007", "ae000000-0000-4000-8000-000000000008"}
	start = make(chan struct{})
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			results[i] = s.RecoverVaultAccess(ctx, vaults[1], ids[winner], bytes.Repeat([]byte{byte(11 + winner)}, 32))
		}(i)
	}
	close(start)
	wg.Wait()
	if results[0] != nil || results[1] != nil {
		t.Fatalf("identical concurrent confirmations: %v", results)
	}
	folderVault, folderDevice := "af000000-0000-4000-8000-000000000003", "ae000000-0000-4000-8000-000000000009"
	folderToken := bytes.Repeat([]byte{13}, 32)
	if err = s.Bootstrap(ctx, folderVault, folderDevice, folderToken); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE devices SET folder_v4_supported=true WHERE id=$1`, folderDevice); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, folderVault); err != nil {
		t.Fatal(err)
	}
	if err = s.DisableVaultAccess(ctx, folderVault, "ab000000-0000-4000-8000-000000000003"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("unsupported folder-mode disable: %v", err)
	}
	if _, err = s.Authenticate(ctx, folderVault, folderToken); err != nil {
		t.Fatalf("unsupported disable revoked device: %v", err)
	}
}

func TestDisableReceiptConcurrentCrossVaultDoesNotPartiallyRevoke(t *testing.T) {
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
	vaults := []string{"ab100000-0000-4000-8000-000000000001", "ab100000-0000-4000-8000-000000000002"}
	devices := []string{"ab200000-0000-4000-8000-000000000001", "ab200000-0000-4000-8000-000000000002"}
	tokens := [][]byte{bytes.Repeat([]byte{0xe1}, 32), bytes.Repeat([]byte{0xe2}, 32)}
	for i := range vaults {
		if err = s.Bootstrap(ctx, vaults[i], devices[i], tokens[i]); err != nil {
			t.Fatal(err)
		}
	}
	var wg sync.WaitGroup
	start := make(chan struct{})
	result := make([]error, 2)
	for i := range result {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			result[i] = s.DisableVaultAccess(ctx, vaults[i], "ab300000-0000-4000-8000-000000000001")
		}(i)
	}
	close(start)
	wg.Wait()
	if (result[0] == nil) == (result[1] == nil) {
		t.Fatalf("expected one committed disable: %v", result)
	}
	for i := range result {
		_, auth := s.Authenticate(ctx, vaults[i], tokens[i])
		if result[i] == nil && !errors.Is(auth, ErrUnauthorized) {
			t.Fatalf("winner remains active: %v", auth)
		}
		if result[i] != nil && auth != nil {
			t.Fatalf("losing transaction revoked a device: %v", auth)
		}
	}
}
