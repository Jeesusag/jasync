package store

import "context"

// VaultCursor returns a point-in-time cursor after serializing authorization
// and protocol checks with writes, revocation and mode transitions.
func (s Store) VaultCursor(ctx context.Context, vaultID, deviceID string) (int64, error) {
	return s.vaultCursor(ctx, vaultID, deviceID, false)
}

func (s Store) VaultCursorFolderV4(ctx context.Context, vaultID, deviceID string) (int64, error) {
	return s.vaultCursor(ctx, vaultID, deviceID, true)
}

func (s Store) vaultCursor(ctx context.Context, vaultID, deviceID string, folderV4 bool) (int64, error) {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	if err = lockRevisionDevice(ctx, tx, vaultID, deviceID, folderV4); err != nil {
		return 0, err
	}
	var cursor int64
	if err = tx.QueryRow(ctx, `SELECT cursor FROM vaults WHERE id=$1`, vaultID).Scan(&cursor); err != nil {
		return 0, err
	}
	if err = tx.Commit(ctx); err != nil {
		return 0, err
	}
	return cursor, nil
}
