package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"jasync/server/migrations"
)

// CancelOperation serializes with Apply. A committed operation cannot be
// cancelled, and a cancelled operation can never be submitted afterwards.
// Only the device which created a cancellation may repeat it.
func (s Store) CancelOperation(ctx context.Context, vaultID, deviceID, operationID string) error {
	return s.cancelOperation(ctx, vaultID, deviceID, operationID, false)
}
func (s Store) CancelOperationFolderV4(ctx context.Context, vaultID, deviceID, operationID string) error {
	return s.cancelOperation(ctx, vaultID, deviceID, operationID, true)
}
func (s Store) cancelOperation(ctx context.Context, vaultID, deviceID, operationID string, folderV4 bool) error {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err = migrations.VerifyForWrite(ctx, tx); err != nil {
		return err
	}
	if err = lockRevisionDevice(ctx, tx, vaultID, deviceID, folderV4); err != nil {
		return err
	}
	var committed bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM operations WHERE vault_id=$1 AND id=$2) OR EXISTS(SELECT 1 FROM revisions WHERE vault_id=$1 AND operation_id=$2)`, vaultID, operationID).Scan(&committed); err != nil {
		return err
	}
	if committed {
		return ErrConflict
	}
	var owner string
	err = tx.QueryRow(ctx, `SELECT device_id::text FROM cancelled_operations WHERE vault_id=$1 AND operation_id=$2`, vaultID, operationID).Scan(&owner)
	if err == nil {
		if owner != deviceID {
			return ErrConflict
		}
		return tx.Commit(ctx)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	var count int
	if err = tx.QueryRow(ctx, `SELECT count(*) FROM cancelled_operations WHERE vault_id=$1`, vaultID).Scan(&count); err != nil {
		return err
	}
	if count >= 10000 {
		return ErrQuota
	}
	if _, err = tx.Exec(ctx, `INSERT INTO cancelled_operations(vault_id,operation_id,device_id) VALUES($1,$2,$3)`, vaultID, operationID, deviceID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// VerifyCancellation confirms the durable reservation and its owner without
// mutating it. It fails closed if histories disagree or the device is revoked.
func (s Store) VerifyCancellation(ctx context.Context, vaultID, deviceID, operationID string) error {
	return s.verifyCancellation(ctx, vaultID, deviceID, operationID, false)
}
func (s Store) VerifyCancellationFolderV4(ctx context.Context, vaultID, deviceID, operationID string) error {
	return s.verifyCancellation(ctx, vaultID, deviceID, operationID, true)
}
func (s Store) verifyCancellation(ctx context.Context, vaultID, deviceID, operationID string, folderV4 bool) error {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err = migrations.VerifyForWrite(ctx, tx); err != nil {
		return err
	}
	if err = lockRevisionDevice(ctx, tx, vaultID, deviceID, folderV4); err != nil {
		return err
	}
	var valid bool
	err = tx.QueryRow(ctx, `SELECT EXISTS (
	 SELECT 1 FROM cancelled_operations c JOIN operation_dispositions d
	 ON d.vault_id=c.vault_id AND d.operation_id=c.operation_id AND d.disposition='cancelled'
	 WHERE c.vault_id=$1 AND c.operation_id=$2 AND c.device_id=$3
	) AND NOT EXISTS (SELECT 1 FROM revisions WHERE vault_id=$1 AND operation_id=$2)
	  AND NOT EXISTS (SELECT 1 FROM operations WHERE vault_id=$1 AND id=$2)`, vaultID, operationID, deviceID).Scan(&valid)
	if err != nil {
		return err
	}
	if !valid {
		return ErrNotFound
	}
	return tx.Commit(ctx)
}
