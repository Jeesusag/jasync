package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5/pgtype"
	"jasync/server/migrations"
)

// DeviceFolderCapability is a self-declaration, not an attestation or an
// authorization to activate a new wire format. Nil means never declared.
type DeviceFolderCapability struct {
	DeviceID string `json:"device_id"`
	FolderV4 *bool  `json:"folder_v4"`
}

// FolderV4Mode reads the irreversible vault fence while holding the same
// locks as capability changes and verifying the integrity guards.
func (s Store) FolderV4Mode(ctx context.Context, vaultID, deviceID string) (bool, error) {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	if err = migrations.VerifyForWrite(ctx, tx); err != nil {
		return false, err
	}
	if err = lockActiveDevice(ctx, tx, vaultID, deviceID); err != nil {
		return false, err
	}
	var enabled bool
	if err = tx.QueryRow(ctx, `SELECT folder_v4_enabled FROM vaults WHERE id=$1`, vaultID).Scan(&enabled); err != nil {
		return false, err
	}
	if err = tx.Commit(ctx); err != nil {
		return false, err
	}
	return enabled, nil
}

// OwnFolderCapability reads the authenticated device's declaration under the
// same vault lock as revocation. Nil means no declaration was recorded.
func (s Store) OwnFolderCapability(ctx context.Context, vaultID, deviceID string) (*bool, error) {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if err = lockActiveDevice(ctx, tx, vaultID, deviceID); err != nil {
		return nil, err
	}
	var declared pgtype.Bool
	if err = tx.QueryRow(ctx, `SELECT folder_v4_supported FROM devices WHERE vault_id=$1 AND id=$2 AND revoked_at IS NULL`, vaultID, deviceID).Scan(&declared); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	if !declared.Valid {
		return nil, nil
	}
	value := declared.Bool
	return &value, nil
}

// SetFolderCapability records only the authenticated device's declaration.
// The vault lock serializes it with revocation and pairing.
func (s Store) SetFolderCapability(ctx context.Context, vaultID, deviceID string, supported bool) error {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	// Verify and lock the database guards before changing a declaration. The
	// vault row lock alone does not prevent privileged trigger DDL.
	if err = migrations.VerifyForWrite(ctx, tx); err != nil {
		return err
	}
	if err = lockActiveDevice(ctx, tx, vaultID, deviceID); err != nil {
		return err
	}
	result, err := tx.Exec(ctx, `UPDATE devices SET folder_v4_supported=$3 WHERE vault_id=$1 AND id=$2 AND revoked_at IS NULL`, vaultID, deviceID, supported)
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return ErrUnauthorized
	}
	return tx.Commit(ctx)
}

// FolderCapabilities returns a bounded, consistent inventory of active
// devices. A missing declaration is represented explicitly as null.
func (s Store) FolderCapabilities(ctx context.Context, vaultID, deviceID string) ([]DeviceFolderCapability, error) {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if err = lockActiveDevice(ctx, tx, vaultID, deviceID); err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, `SELECT id::text,folder_v4_supported FROM devices WHERE vault_id=$1 AND revoked_at IS NULL ORDER BY id LIMIT 1001`, vaultID)
	if err != nil {
		return nil, err
	}
	result := make([]DeviceFolderCapability, 0)
	for rows.Next() {
		var item DeviceFolderCapability
		var declared pgtype.Bool
		if err = rows.Scan(&item.DeviceID, &declared); err != nil {
			rows.Close()
			return nil, err
		}
		if declared.Valid {
			value := declared.Bool
			item.FolderV4 = &value
		}
		result = append(result, item)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}
	if len(result) > 1000 {
		return nil, errors.New("device capability inventory limit exceeded")
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return result, nil
}
