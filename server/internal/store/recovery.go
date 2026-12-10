package store

import (
	"bytes"
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"jasync/server/migrations"
)

const RecoveryKDF = "argon2id-v19-m65536-t3-p1"

var ErrNotFound = errors.New("not found")

type RecoveryEnvelope struct {
	Version                 int
	KDF                     string
	Salt, Nonce, Ciphertext []byte
}

func lockActiveDevice(ctx context.Context, tx pgx.Tx, vaultID, deviceID string) error {
	var cursor int64
	err := tx.QueryRow(ctx, `SELECT cursor FROM vaults WHERE id=$1 FOR UPDATE`, vaultID).Scan(&cursor)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrUnauthorized
	}
	if err != nil {
		return err
	}
	var active bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM devices WHERE vault_id=$1 AND id=$2 AND revoked_at IS NULL)`, vaultID, deviceID).Scan(&active); err != nil {
		return err
	}
	if !active {
		return ErrUnauthorized
	}
	return nil
}

func checkRevisionMode(enabled, declared, folderV4 bool) error {
	if folderV4 && !declared {
		return ErrUnauthorized
	}
	if enabled != folderV4 {
		return ErrFolderMode
	}
	return nil
}

// A preflight outside the vault transaction would race with activation.
func lockRevisionDevice(ctx context.Context, tx pgx.Tx, vaultID, deviceID string, folderV4 bool) error {
	if err := lockActiveDevice(ctx, tx, vaultID, deviceID); err != nil {
		return err
	}
	var enabled, declared bool
	if err := tx.QueryRow(ctx, `SELECT v.folder_v4_enabled,COALESCE(d.folder_v4_supported,false) FROM vaults v JOIN devices d ON d.vault_id=v.id WHERE v.id=$1 AND d.id=$2`, vaultID, deviceID).Scan(&enabled, &declared); err != nil {
		return err
	}
	return checkRevisionMode(enabled, declared, folderV4)
}

// SetRecovery is write-once. Rotation or replacement requires a future protocol.
func (s Store) SetRecovery(ctx context.Context, vaultID, deviceID string, e RecoveryEnvelope) error {
	if e.Version != 1 || e.KDF != RecoveryKDF || len(e.Salt) != 16 || len(e.Nonce) != 12 || len(e.Ciphertext) != 48 {
		return ErrInvalid
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err = migrations.VerifyForWrite(ctx, tx); err != nil {
		return err
	}
	if err = lockActiveDevice(ctx, tx, vaultID, deviceID); err != nil {
		return err
	}
	var existing RecoveryEnvelope
	err = tx.QueryRow(ctx, `SELECT version,kdf,salt,nonce,ciphertext FROM vault_recovery_envelopes WHERE vault_id=$1`, vaultID).Scan(&existing.Version, &existing.KDF, &existing.Salt, &existing.Nonce, &existing.Ciphertext)
	if err == nil {
		if existing.Version != e.Version || existing.KDF != e.KDF || !bytes.Equal(existing.Salt, e.Salt) || !bytes.Equal(existing.Nonce, e.Nonce) || !bytes.Equal(existing.Ciphertext, e.Ciphertext) {
			return ErrConflict
		}
		return tx.Commit(ctx)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	// A fresh envelope generated after revisions already exist may wrap a
	// different key and make existing history unrecoverable. The vault row is
	// already locked, so a concurrent revision cannot pass this check midway.
	var cursor int64
	var hasRevisions bool
	if err = tx.QueryRow(ctx, `SELECT cursor, EXISTS(SELECT 1 FROM revisions WHERE vault_id=$1) FROM vaults WHERE id=$1`, vaultID).Scan(&cursor, &hasRevisions); err != nil {
		return err
	}
	if cursor != 0 || hasRevisions {
		return ErrConflict
	}
	if _, err = tx.Exec(ctx, `INSERT INTO vault_recovery_envelopes(vault_id,version,kdf,salt,nonce,ciphertext) VALUES($1,$2,$3,$4,$5,$6)`, vaultID, e.Version, e.KDF, e.Salt, e.Nonce, e.Ciphertext); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (s Store) GetRecovery(ctx context.Context, vaultID, deviceID string) (RecoveryEnvelope, error) {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return RecoveryEnvelope{}, err
	}
	defer tx.Rollback(ctx)
	if err = lockActiveDevice(ctx, tx, vaultID, deviceID); err != nil {
		return RecoveryEnvelope{}, err
	}
	var e RecoveryEnvelope
	err = tx.QueryRow(ctx, `SELECT version,kdf,salt,nonce,ciphertext FROM vault_recovery_envelopes WHERE vault_id=$1`, vaultID).Scan(&e.Version, &e.KDF, &e.Salt, &e.Nonce, &e.Ciphertext)
	if errors.Is(err, pgx.ErrNoRows) {
		return RecoveryEnvelope{}, ErrNotFound
	}
	if err != nil {
		return RecoveryEnvelope{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return RecoveryEnvelope{}, err
	}
	return e, nil
}
