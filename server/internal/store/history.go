package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// Revision returns an immutable encrypted revision scoped to an active device.
func (s Store) Revision(ctx context.Context, vaultID, deviceID string, cursor int64) (Revision, error) {
	return s.revision(ctx, vaultID, deviceID, cursor, false)
}
func (s Store) RevisionFolderV4(ctx context.Context, vaultID, deviceID string, cursor int64) (Revision, error) {
	return s.revision(ctx, vaultID, deviceID, cursor, true)
}
func (s Store) revision(ctx context.Context, vaultID, deviceID string, cursor int64, folderV4 bool) (Revision, error) {
	if cursor < 1 {
		return Revision{}, ErrInvalid
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return Revision{}, err
	}
	defer tx.Rollback(ctx)
	if err = lockRevisionDevice(ctx, tx, vaultID, deviceID, folderV4); err != nil {
		return Revision{}, err
	}
	var r Revision
	err = tx.QueryRow(ctx, `SELECT cursor,file_id::text,operation_id::text,device_id::text,base_cursor,kind,protocol_version,nonce,ciphertext,payload_format FROM revisions WHERE vault_id=$1 AND cursor=$2`, vaultID, cursor).Scan(&r.Cursor, &r.FileID, &r.OperationID, &r.DeviceID, &r.Base, &r.Kind, &r.ProtocolVersion, &r.Nonce, &r.Ciphertext, &r.PayloadFormat)
	if errors.Is(err, pgx.ErrNoRows) {
		return Revision{}, ErrNotFound
	}
	if err != nil {
		return Revision{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return Revision{}, err
	}
	return r, nil
}

// History pages backwards, one revision at a time to bound payload memory.
// before=0 starts at the newest revision; subsequent pages exclude before.
func (s Store) History(ctx context.Context, vaultID, deviceID, fileID string, before int64) ([]Revision, error) {
	return s.history(ctx, vaultID, deviceID, fileID, before, false)
}
func (s Store) HistoryFolderV4(ctx context.Context, vaultID, deviceID, fileID string, before int64) ([]Revision, error) {
	return s.history(ctx, vaultID, deviceID, fileID, before, true)
}
func (s Store) history(ctx context.Context, vaultID, deviceID, fileID string, before int64, folderV4 bool) ([]Revision, error) {
	if before < 0 {
		return nil, ErrInvalid
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if err = lockRevisionDevice(ctx, tx, vaultID, deviceID, folderV4); err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, `SELECT cursor,file_id::text,operation_id::text,device_id::text,base_cursor,kind,protocol_version,nonce,ciphertext,payload_format FROM revisions WHERE vault_id=$1 AND file_id=$2 AND ($3=0 OR cursor<$3) ORDER BY cursor DESC LIMIT 1`, vaultID, fileID, before)
	if err != nil {
		return nil, err
	}
	var result []Revision
	for rows.Next() {
		var r Revision
		if err = rows.Scan(&r.Cursor, &r.FileID, &r.OperationID, &r.DeviceID, &r.Base, &r.Kind, &r.ProtocolVersion, &r.Nonce, &r.Ciphertext, &r.PayloadFormat); err != nil {
			rows.Close()
			return nil, err
		}
		result = append(result, r)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return result, nil
}
