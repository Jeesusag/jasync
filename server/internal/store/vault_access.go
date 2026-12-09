package store

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"errors"

	"github.com/jackc/pgx/v5"
	"jasync/server/migrations"
)

// DisableVaultAccess revokes every active device while holding the same vault
// lock used by pairing and writes. It never deletes ciphertext or history.
// Already-running requests that acquired the lock first can finish.
func (s Store) DisableVaultAccess(ctx context.Context, vaultID, operationID string) error {
	if !pairingDeviceID.MatchString(vaultID) || !pairingDeviceID.MatchString(operationID) {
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
	// Only the administrative role can access these receipts. Hold a table
	// lock while checking the uniqueness and immutable-history protections.
	if _, err = tx.Exec(ctx, `LOCK TABLE vault_access_disables IN ROW EXCLUSIVE MODE`); err != nil {
		return err
	}
	var protected bool
	err = tx.QueryRow(ctx, `SELECT
	 EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
	 JOIN pg_catalog.pg_constraint k ON k.conrelid=c.oid AND k.contype='p' AND k.convalidated
	 JOIN pg_catalog.pg_index i ON i.indexrelid=k.conindid AND i.indisunique AND i.indisvalid AND i.indisready
	 WHERE n.nspname=current_schema() AND c.relname='vault_access_disables' AND c.relkind='r'
	 AND (SELECT array_agg(a.attname::text ORDER BY x.ord) FROM unnest(k.conkey) WITH ORDINALITY x(attnum,ord)
	 JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum=x.attnum)=ARRAY['operation_id']::text[])
	 AND 2=(SELECT count(*) FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
	 JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
	 WHERE n.nspname=current_schema() AND c.relname='vault_access_disables' AND p.pronamespace=n.oid
	 AND p.proname='jasync_reject_history_mutation' AND NOT t.tgisinternal AND t.tgenabled IN ('O','A')
	 AND ((t.tgname='jasync_immutable_vault_access_disables' AND t.tgtype=27)
	 OR (t.tgname='jasync_no_truncate_vault_access_disables' AND t.tgtype=34)))`).Scan(&protected)
	if err != nil {
		return err
	}
	if !protected {
		return errors.New("vault access receipt protections are missing")
	}
	var cursor int64
	var folderMode bool
	if err = tx.QueryRow(ctx, `SELECT cursor,folder_v4_enabled FROM vaults WHERE id=$1 FOR UPDATE`, vaultID).Scan(&cursor, &folderMode); err != nil {
		if err == pgx.ErrNoRows {
			return ErrUnauthorized
		}
		return err
	}
	var receiptVault string
	err = tx.QueryRow(ctx, `SELECT vault_id::text FROM vault_access_disables WHERE operation_id=$1`, operationID).Scan(&receiptVault)
	if err == nil {
		if receiptVault != vaultID {
			return ErrConflict
		}
		return tx.Commit(ctx)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	// A legacy recovery credential cannot be enrolled into folder-v4 mode.
	if folderMode {
		return ErrInvalid
	}
	if _, err = tx.Exec(ctx, `UPDATE devices SET revoked_at=clock_timestamp() WHERE vault_id=$1 AND revoked_at IS NULL`, vaultID); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `INSERT INTO vault_access_disables(operation_id,vault_id) VALUES($1,$2)`, operationID, vaultID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// RecoverVaultAccess adds a fresh operator device only when no active device
// remains. A matching active credential confirms an earlier attempt without
// modifying state. It never restores keys or un-revokes old devices.
func (s Store) RecoverVaultAccess(ctx context.Context, vaultID, deviceID string, token []byte) error {
	if len(token) != 32 || !pairingDeviceID.MatchString(vaultID) || !pairingDeviceID.MatchString(deviceID) {
		return ErrInvalid
	}
	hash := sha256.Sum256(token)
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err = migrations.VerifyForWrite(ctx, tx); err != nil {
		return err
	}
	var cursor int64
	var folderMode bool
	if err = tx.QueryRow(ctx, `SELECT cursor,folder_v4_enabled FROM vaults WHERE id=$1 FOR UPDATE`, vaultID).Scan(&cursor, &folderMode); err != nil {
		if err == pgx.ErrNoRows {
			return ErrUnauthorized
		}
		return err
	}
	if folderMode {
		return ErrInvalid
	}
	var stored []byte
	err = tx.QueryRow(ctx, `SELECT token_hash FROM devices WHERE vault_id=$1 AND id=$2 AND revoked_at IS NULL`, vaultID, deviceID).Scan(&stored)
	if err == nil {
		if subtle.ConstantTimeCompare(stored, hash[:]) != 1 {
			return ErrConflict
		}
		return tx.Commit(ctx)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	var active bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM devices WHERE vault_id=$1 AND revoked_at IS NULL)`, vaultID).Scan(&active); err != nil {
		return err
	}
	if active {
		return ErrConflict
	}
	if _, err = tx.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES($1,$2,$3)`, deviceID, vaultID, hash[:]); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
