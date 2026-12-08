package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"jasync/server/migrations"
)

// IssuePairing is for a trusted operator or an already authorized issuer.
// It is intentionally not exposed by the experimental HTTP API yet.
func (s Store) IssuePairing(ctx context.Context, vaultID, issuerID string) ([]byte, error) {
	code := make([]byte, 32)
	if _, err := rand.Read(code); err != nil {
		return nil, err
	}
	hash := sha256.Sum256(code)
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	var cursor int64
	if err = tx.QueryRow(ctx, `SELECT cursor FROM vaults WHERE id=$1 FOR UPDATE`, vaultID).Scan(&cursor); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrUnauthorized
		}
		return nil, err
	}
	var authorized bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM devices WHERE vault_id=$1 AND id=$2 AND revoked_at IS NULL)`, vaultID, issuerID).Scan(&authorized); err != nil {
		return nil, err
	}
	if !authorized {
		return nil, ErrUnauthorized
	}
	_, err = tx.Exec(ctx, `INSERT INTO pairing_codes(code_hash,vault_id,issued_by,expires_at) VALUES($1,$2,$3,now()+interval '10 minutes')`, hash[:], vaultID, issuerID)
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return code, nil
}

type PairingResult struct {
	VaultID  string
	DeviceID string
	Token    []byte
}

// RedeemPairing consumes a code once and creates its device in one transaction.
// A lost response requires a new code: credentials cannot be recovered from DB.
func (s Store) RedeemPairing(ctx context.Context, code []byte) (PairingResult, error) {
	if len(code) != 32 {
		return PairingResult{}, ErrUnauthorized
	}
	token := make([]byte, 32)
	if _, err := rand.Read(token); err != nil {
		return PairingResult{}, err
	}
	id := make([]byte, 16)
	if _, err := rand.Read(id); err != nil {
		return PairingResult{}, err
	}
	id[6] = (id[6] & 0x0f) | 0x40
	id[8] = (id[8] & 0x3f) | 0x80
	deviceID := fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
	hash := sha256.Sum256(code)
	tokenHash := sha256.Sum256(token)
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return PairingResult{}, err
	}
	defer tx.Rollback(ctx)
	if err = migrations.VerifyForWrite(ctx, tx); err != nil {
		return PairingResult{}, err
	}
	// Lock order is vault then code, matching revocation and invitation issuance.
	var vaultID string
	err = tx.QueryRow(ctx, `SELECT vault_id::text FROM pairing_codes WHERE code_hash=$1`, hash[:]).Scan(&vaultID)
	if errors.Is(err, pgx.ErrNoRows) {
		return PairingResult{}, ErrUnauthorized
	}
	if err != nil {
		return PairingResult{}, err
	}
	var cursor int64
	if err = tx.QueryRow(ctx, `SELECT cursor FROM vaults WHERE id=$1 FOR UPDATE`, vaultID).Scan(&cursor); err != nil {
		return PairingResult{}, err
	}
	var issuer string
	err = tx.QueryRow(ctx, `UPDATE pairing_codes SET consumed_at=clock_timestamp() WHERE code_hash=$1 AND consumed_at IS NULL AND expires_at>clock_timestamp() RETURNING issued_by::text`, hash[:]).Scan(&issuer)
	if errors.Is(err, pgx.ErrNoRows) {
		return PairingResult{}, ErrUnauthorized
	}
	if err != nil {
		return PairingResult{}, err
	}
	var active bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM devices WHERE id=$1 AND vault_id=$2 AND revoked_at IS NULL)`, issuer, vaultID).Scan(&active); err != nil {
		return PairingResult{}, err
	}
	if !active {
		return PairingResult{}, ErrUnauthorized
	}
	if _, err = tx.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES($1,$2,$3)`, deviceID, vaultID, tokenHash[:]); err != nil {
		return PairingResult{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return PairingResult{}, err
	}
	return PairingResult{VaultID: vaultID, DeviceID: deviceID, Token: token}, nil
}
