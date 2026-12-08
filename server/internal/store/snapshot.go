package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// SnapshotPage returns at most one encrypted latest revision per file at a
// fixed vault cursor. History is retained, so later pages remain stable even
// when writers commit after the initial cut. The caller continues using the
// last returned file ID and retains the original cut until an empty page.
func (s Store) SnapshotPage(ctx context.Context, vaultID, deviceID string, cut *int64, after *string) (int64, []Revision, error) {
	return s.snapshotPage(ctx, vaultID, deviceID, cut, after, false)
}
func (s Store) SnapshotPageFolderV4(ctx context.Context, vaultID, deviceID string, cut *int64, after *string) (int64, []Revision, error) {
	return s.snapshotPage(ctx, vaultID, deviceID, cut, after, true)
}
func (s Store) snapshotPage(ctx context.Context, vaultID, deviceID string, cut *int64, after *string, folderV4 bool) (int64, []Revision, error) {
	if cut != nil && *cut < 0 {
		return 0, nil, ErrInvalid
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return 0, nil, err
	}
	defer tx.Rollback(ctx)
	var current int64
	var folderEnabled bool
	err = tx.QueryRow(ctx, `SELECT cursor,folder_v4_enabled FROM vaults WHERE id=$1 FOR UPDATE`, vaultID).Scan(&current, &folderEnabled)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil, ErrUnauthorized
	}
	if err != nil {
		return 0, nil, err
	}
	var active, declared bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM devices WHERE vault_id=$1 AND id=$2 AND revoked_at IS NULL),EXISTS(SELECT 1 FROM devices WHERE vault_id=$1 AND id=$2 AND revoked_at IS NULL AND folder_v4_supported IS TRUE)`, vaultID, deviceID).Scan(&active, &declared); err != nil {
		return 0, nil, err
	}
	if !active {
		return 0, nil, ErrUnauthorized
	}
	if err = checkRevisionMode(folderEnabled, declared, folderV4); err != nil {
		return 0, nil, err
	}
	selected := current
	if cut != nil {
		selected = *cut
	}
	if selected > current {
		return 0, nil, ErrInvalid
	}
	rows, err := tx.Query(ctx, `SELECT cursor,file_id::text,operation_id::text,device_id::text,base_cursor,kind,protocol_version,nonce,ciphertext,payload_format
		FROM (SELECT DISTINCT ON (file_id) cursor,file_id,operation_id,device_id,base_cursor,kind,protocol_version,nonce,ciphertext,payload_format
		      FROM revisions WHERE vault_id=$1 AND cursor<=$2 AND ($3::uuid IS NULL OR file_id>$3::uuid)
		      ORDER BY file_id,cursor DESC) AS latest ORDER BY file_id LIMIT 1`, vaultID, selected, after)
	if err != nil {
		return 0, nil, err
	}
	var revisions []Revision
	for rows.Next() {
		var r Revision
		if err = rows.Scan(&r.Cursor, &r.FileID, &r.OperationID, &r.DeviceID, &r.Base, &r.Kind, &r.ProtocolVersion, &r.Nonce, &r.Ciphertext, &r.PayloadFormat); err != nil {
			rows.Close()
			return 0, nil, err
		}
		revisions = append(revisions, r)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return 0, nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return 0, nil, err
	}
	return selected, revisions, nil
}
