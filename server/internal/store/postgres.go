// Package store contains the experimental PostgreSQL revision store used by
// the authenticated API. It is not ready for production use.
package store

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"jasync/server/migrations"
)

var (
	ErrUnauthorized   = errors.New("device unavailable or revoked")
	ErrConflict       = errors.New("revision conflict")
	ErrOperationReuse = errors.New("operation id reused with different payload")
	ErrInvalid        = errors.New("invalid operation")
	ErrQuota          = errors.New("encrypted revision quota exceeded")
	ErrCancelled      = errors.New("operation cancelled")
	ErrFolderMode     = errors.New("legacy revision protocol unavailable for folder-enabled vault")
)

const DefaultQuotaBytes int64 = 2 * 1024 * 1024 * 1024

// DB is implemented by a pgx connection or connection pool.
type DB interface {
	Begin(context.Context) (pgx.Tx, error)
	QueryRow(context.Context, string, ...any) pgx.Row
}
type Store struct {
	DB DB
	// QuotaBytes counts encrypted revision contents, including retained history.
	// Zero selects DefaultQuotaBytes; it is not a physical disk limit.
	QuotaBytes int64
}

type Operation struct {
	VaultID, DeviceID, ID, FileID string
	Kind                          string
	ProtocolVersion               int
	PayloadFormat                 int   // zero means absent on historical version 1
	ExpectedVaultCursor           int64 // transactional precondition, not part of operation identity
	CheckVaultCursor              bool
	Base                          int64
	Nonce, Ciphertext             []byte
}

type Revision struct {
	Cursor          int64  `json:"cursor,string"`
	FileID          string `json:"file_id"`
	OperationID     string `json:"operation_id"`
	DeviceID        string `json:"device_id"`
	Base            int64  `json:"base_revision,string"`
	Kind            string `json:"kind"`
	ProtocolVersion int    `json:"protocol_version"`
	PayloadFormat   *int   `json:"payload_format,omitempty"`
	Nonce           []byte `json:"nonce"`
	Ciphertext      []byte `json:"ciphertext"`
}

// Authenticate compares only a hash of a high-entropy device token in the database.
func (s Store) Authenticate(ctx context.Context, vaultID string, token []byte) (string, error) {
	if len(token) != 32 {
		return "", ErrUnauthorized
	}
	hash := sha256.Sum256(token)
	var id string
	err := s.DB.QueryRow(ctx, `SELECT id::text FROM devices WHERE vault_id=$1 AND token_hash=$2 AND revoked_at IS NULL`, vaultID, hash[:]).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrUnauthorized
	}
	return id, err
}

// DeviceActive is used to recheck a WebSocket ticket after revocation.
func (s Store) DeviceActive(ctx context.Context, vaultID, deviceID string) (bool, error) {
	var active bool
	err := s.DB.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM devices d JOIN vaults v ON v.id=d.vault_id WHERE d.vault_id=$1 AND d.id=$2 AND d.revoked_at IS NULL AND NOT v.folder_v4_enabled)`, vaultID, deviceID).Scan(&active)
	return active, err
}

// DeviceActiveFolderV4 checks eligibility for future folder-aware event paths.
func (s Store) DeviceActiveFolderV4(ctx context.Context, vaultID, deviceID string) (bool, error) {
	var active bool
	err := s.DB.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM devices d JOIN vaults v ON v.id=d.vault_id WHERE d.vault_id=$1 AND d.id=$2 AND d.revoked_at IS NULL AND d.folder_v4_supported IS TRUE AND v.folder_v4_enabled)`, vaultID, deviceID).Scan(&active)
	return active, err
}

// Changes checks revocation while holding the same vault lock used for writes.
func (s Store) Changes(ctx context.Context, vaultID, deviceID string, after int64, limit int) ([]Revision, error) {
	return s.changes(ctx, vaultID, deviceID, after, limit, false)
}

func (s Store) ChangesFolderV4(ctx context.Context, vaultID, deviceID string, after int64, limit int) ([]Revision, error) {
	return s.changes(ctx, vaultID, deviceID, after, limit, true)
}

func (s Store) changes(ctx context.Context, vaultID, deviceID string, after int64, limit int, folderV4 bool) ([]Revision, error) {
	if after < 0 || limit < 1 || limit > 100 {
		return nil, ErrInvalid
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	var cursor int64
	var folderEnabled bool
	if err = tx.QueryRow(ctx, `SELECT cursor,folder_v4_enabled FROM vaults WHERE id=$1 FOR UPDATE`, vaultID).Scan(&cursor, &folderEnabled); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrUnauthorized
		}
		return nil, err
	}
	var authorized, declared bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM devices WHERE vault_id=$1 AND id=$2 AND revoked_at IS NULL),EXISTS (SELECT 1 FROM devices WHERE vault_id=$1 AND id=$2 AND revoked_at IS NULL AND folder_v4_supported IS TRUE)`, vaultID, deviceID).Scan(&authorized, &declared); err != nil {
		return nil, err
	}
	if !authorized {
		return nil, ErrUnauthorized
	}
	if err = checkRevisionMode(folderEnabled, declared, folderV4); err != nil {
		return nil, err
	}
	if after > cursor {
		return nil, ErrInvalid
	}
	rows, err := tx.Query(ctx, `SELECT cursor,file_id::text,operation_id::text,device_id::text,base_cursor,kind,protocol_version,nonce,ciphertext,payload_format FROM revisions WHERE vault_id=$1 AND cursor>$2 ORDER BY cursor LIMIT $3`, vaultID, after, limit)
	if err != nil {
		return nil, err
	}
	var revisions []Revision
	for rows.Next() {
		var r Revision
		if err := rows.Scan(&r.Cursor, &r.FileID, &r.OperationID, &r.DeviceID, &r.Base, &r.Kind, &r.ProtocolVersion, &r.Nonce, &r.Ciphertext, &r.PayloadFormat); err != nil {
			rows.Close()
			return nil, err
		}
		revisions = append(revisions, r)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return revisions, nil
}

// digest encodes each field with a length prefix to prevent ambiguous concatenation.
func digest(op Operation) [32]byte {
	h := sha256.New()
	fields := [][]byte{[]byte(op.VaultID), []byte(op.DeviceID), []byte(op.ID), []byte(op.FileID), []byte(op.Kind), binary.BigEndian.AppendUint64(nil, uint64(op.ProtocolVersion)), binary.BigEndian.AppendUint64(nil, uint64(op.Base)), op.Nonce, op.Ciphertext}
	if op.ProtocolVersion == 2 {
		fields = append(fields, []byte("jasync-payload-format-v2"), binary.BigEndian.AppendUint64(nil, uint64(op.PayloadFormat)))
	}
	for _, field := range fields {
		var size [8]byte
		binary.BigEndian.PutUint64(size[:], uint64(len(field)))
		h.Write(size[:])
		h.Write(field)
	}
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

// RevisionDigest hashes the revision actually read from storage, using the
// same framed fields as operation deduplication. It is not an authentication
// mechanism for an untrusted server.
func RevisionDigest(vaultID string, revision Revision) [32]byte {
	format := 0
	if revision.PayloadFormat != nil {
		format = *revision.PayloadFormat
	}
	return digest(Operation{VaultID: vaultID, DeviceID: revision.DeviceID, ID: revision.OperationID, FileID: revision.FileID, Kind: revision.Kind, ProtocolVersion: revision.ProtocolVersion, PayloadFormat: format, Base: revision.Base, Nonce: revision.Nonce, Ciphertext: revision.Ciphertext})
}

// Apply takes the vault lock before checking authorization. Revocation must take
// the same lock: whichever transaction acquires it first determines the outcome.
// DeviceID must be obtained from authenticated server-side state, never a client claim.
func (s Store) Apply(ctx context.Context, op Operation) (int64, error) {
	return s.apply(ctx, op, false)
}

// SupportsVaultCursorPrecondition identifies the implementation that checks
// the expected cursor inside the same transaction as the write.
func (s Store) SupportsVaultCursorPrecondition() {}

// SupportsLegacyVaultCursorPrecondition covers the v1 write transaction too.
func (s Store) SupportsLegacyVaultCursorPrecondition() {}

func (s Store) ApplyFolderV4(ctx context.Context, op Operation) (int64, error) {
	return s.apply(ctx, op, true)
}

func (s Store) apply(ctx context.Context, op Operation, folderV4 bool) (int64, error) {
	validFormat := (op.ProtocolVersion == 1 && op.PayloadFormat == 0) || (folderV4 && op.ProtocolVersion == 2 && op.PayloadFormat >= 1 && op.PayloadFormat <= 4)
	validPrecondition := (!op.CheckVaultCursor && op.ExpectedVaultCursor == 0) || (op.CheckVaultCursor && op.ExpectedVaultCursor >= 0 && ((!folderV4 && op.ProtocolVersion == 1) || (folderV4 && op.ProtocolVersion == 2)))
	if op.Base < 0 || (op.Kind != "put" && op.Kind != "delete") || !validFormat || !validPrecondition || len(op.Nonce) != 12 || len(op.Ciphertext) < 16 || len(op.Ciphertext) > 25*1024*1024+16 {
		return 0, ErrInvalid
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	if err = migrations.VerifyForWrite(ctx, tx); err != nil {
		return 0, err
	}
	var cursor, storedBytes int64
	var folderEnabled bool
	if err = tx.QueryRow(ctx, `SELECT cursor,stored_ciphertext_bytes,folder_v4_enabled FROM vaults WHERE id=$1 FOR UPDATE`, op.VaultID).Scan(&cursor, &storedBytes, &folderEnabled); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return 0, ErrUnauthorized
		}
		return 0, err
	}
	var authorized, declared bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM devices WHERE vault_id=$1 AND id=$2 AND revoked_at IS NULL),EXISTS (SELECT 1 FROM devices WHERE vault_id=$1 AND id=$2 AND revoked_at IS NULL AND folder_v4_supported IS TRUE)`, op.VaultID, op.DeviceID).Scan(&authorized, &declared); err != nil {
		return 0, err
	}
	if !authorized {
		return 0, ErrUnauthorized
	}
	if err = checkRevisionMode(folderEnabled, declared, folderV4); err != nil {
		return 0, err
	}
	want := digest(op)
	var priorHash []byte
	var prior int64
	err = tx.QueryRow(ctx, `SELECT request_hash, result_cursor FROM operations WHERE vault_id=$1 AND id=$2`, op.VaultID, op.ID).Scan(&priorHash, &prior)
	if err == nil {
		if string(priorHash) != string(want[:]) {
			return 0, ErrOperationReuse
		}
		return prior, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return 0, err
	}
	// After activation an old envelope may be acknowledged only if it was
	// already committed before the transition. New writes require bound format.
	if folderV4 && op.ProtocolVersion == 1 {
		return 0, ErrInvalid
	}
	var cancelled bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM cancelled_operations WHERE vault_id=$1 AND operation_id=$2)`, op.VaultID, op.ID).Scan(&cancelled); err != nil {
		return 0, err
	}
	if cancelled {
		return 0, ErrCancelled
	}
	// Every new v2 operation uses a vault-wide precondition. Clients must
	// also compare an authenticated inventory for operations that can change
	// paths. Committed retries returned above remain recoverable without it.
	if folderV4 && op.ProtocolVersion == 2 && !op.CheckVaultCursor {
		return 0, ErrInvalid
	}
	// A committed retry above remains valid even if the vault advanced after
	// its acknowledgement was lost. Only a new operation is conditional.
	if op.CheckVaultCursor && op.ExpectedVaultCursor != cursor {
		return 0, ErrConflict
	}
	var current int64
	err = tx.QueryRow(ctx, `SELECT current_cursor FROM files WHERE vault_id=$1 AND id=$2`, op.VaultID, op.FileID).Scan(&current)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return 0, err
	}
	if current != op.Base {
		return 0, ErrConflict
	}
	quota := s.QuotaBytes
	if quota == 0 {
		quota = DefaultQuotaBytes
	}
	if quota < 0 {
		return 0, ErrInvalid
	}
	newBytes := int64(len(op.Ciphertext))
	if newBytes > quota || storedBytes > quota-newBytes {
		return 0, ErrQuota
	}
	if op.Kind == "delete" {
		// A tombstone must refer to an existing live revision. Idempotent
		// retries have already returned above, before this state check.
		if current == 0 {
			return 0, ErrInvalid
		}
		var previousKind string
		if err = tx.QueryRow(ctx, `SELECT kind FROM revisions WHERE vault_id=$1 AND cursor=$2 AND file_id=$3`, op.VaultID, current, op.FileID).Scan(&previousKind); err != nil {
			return 0, err
		}
		if previousKind == "delete" {
			return 0, ErrInvalid
		}
	}
	if cursor == int64(^uint64(0)>>1) {
		return 0, fmt.Errorf("cursor exhausted")
	}
	cursor++
	var expectedCursor *int64
	if op.CheckVaultCursor {
		expectedCursor = &op.ExpectedVaultCursor
	}
	_, err = tx.Exec(ctx, `INSERT INTO revisions (vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,nonce,ciphertext,payload_format,expected_vault_cursor) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULLIF($11,0),$12)`, op.VaultID, cursor, op.FileID, op.Base, op.DeviceID, op.ID, op.Kind, op.ProtocolVersion, op.Nonce, op.Ciphertext, op.PayloadFormat, expectedCursor)
	if err != nil {
		return 0, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO files (vault_id,id,current_cursor) VALUES ($1,$2,$3) ON CONFLICT (vault_id,id) DO UPDATE SET current_cursor=excluded.current_cursor`, op.VaultID, op.FileID, cursor)
	if err != nil {
		return 0, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO operations (vault_id,id,request_hash,result_cursor) VALUES ($1,$2,$3,$4)`, op.VaultID, op.ID, want[:], cursor)
	if err != nil {
		return 0, err
	}
	_, err = tx.Exec(ctx, `UPDATE vaults SET cursor=$2 WHERE id=$1`, op.VaultID, cursor)
	if err != nil {
		return 0, err
	}
	if err = tx.Commit(ctx); err != nil {
		return 0, err
	}
	return cursor, nil
}

// Revoke serializes with Apply so no write can commit after revocation has won the lock.
func (s Store) Revoke(ctx context.Context, vaultID, deviceID string) error {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var cursor int64
	if err = tx.QueryRow(ctx, `SELECT cursor FROM vaults WHERE id=$1 FOR UPDATE`, vaultID).Scan(&cursor); err != nil {
		return err
	}
	result, err := tx.Exec(ctx, `UPDATE devices SET revoked_at=now() WHERE vault_id=$1 AND id=$2 AND revoked_at IS NULL`, vaultID, deviceID)
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return ErrUnauthorized
	}
	return tx.Commit(ctx)
}

// RevokeWithCredential verifies the selected administrator and prevents its
// self-revocation under the same vault lock as the update. Other administrators
// with direct database access remain outside this protection.
func (s Store) RevokeWithCredential(ctx context.Context, vaultID, administratorID, targetID string, token []byte) error {
	if len(token) != 32 || administratorID == targetID {
		return ErrUnauthorized
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err = lockActiveDevice(ctx, tx, vaultID, administratorID); err != nil {
		return err
	}
	hash := sha256.Sum256(token)
	var valid bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM devices WHERE vault_id=$1 AND id=$2 AND token_hash=$3 AND revoked_at IS NULL)`, vaultID, administratorID, hash[:]).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return ErrUnauthorized
	}
	result, err := tx.Exec(ctx, `UPDATE devices SET revoked_at=now() WHERE vault_id=$1 AND id=$2 AND revoked_at IS NULL`, vaultID, targetID)
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return ErrUnauthorized
	}
	return tx.Commit(ctx)
}
