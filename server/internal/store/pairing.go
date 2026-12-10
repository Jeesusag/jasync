package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"fmt"
	"regexp"

	"github.com/jackc/pgx/v5"
	"jasync/server/migrations"
)

// IssuePairing is for a trusted operator or an already authorized issuer.
// It is intentionally not exposed by the experimental HTTP API yet.
func (s Store) IssuePairing(ctx context.Context, vaultID, issuerID string) ([]byte, error) {
	return s.issuePairing(ctx, vaultID, issuerID, nil, false)
}

// IssuePairingWithCredential checks the issuer token while holding the same
// vault lock that serializes revocation and invitation creation.
func (s Store) IssuePairingWithCredential(ctx context.Context, vaultID, issuerID string, token []byte) ([]byte, error) {
	if len(token) != 32 {
		return nil, ErrUnauthorized
	}
	return s.issuePairing(ctx, vaultID, issuerID, token, true)
}

func (s Store) issuePairing(ctx context.Context, vaultID, issuerID string, token []byte, guarded bool) ([]byte, error) {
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
	if guarded {
		tokenHash := sha256.Sum256(token)
		if err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM devices WHERE vault_id=$1 AND id=$2 AND token_hash=$3 AND revoked_at IS NULL)`, vaultID, issuerID, tokenHash[:]).Scan(&authorized); err != nil {
			return nil, err
		}
		if !authorized {
			return nil, ErrUnauthorized
		}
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

var pairingDeviceID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// CancelPairingRetryable fences a pending redemption, or confirms a matching
// cancellation after an uncertain response. A prior redemption is a conflict;
// this operation never revokes or deletes a device.
func (s Store) CancelPairingRetryable(ctx context.Context, code []byte, deviceID string, token []byte) error {
	return s.cancelPairingRetryable(ctx, code, deviceID, token, "")
}

func (s Store) CancelPairingForVault(ctx context.Context, code []byte, deviceID string, token []byte, expectedVault string) error {
	if !pairingDeviceID.MatchString(expectedVault) {
		return ErrUnauthorized
	}
	return s.cancelPairingRetryable(ctx, code, deviceID, token, expectedVault)
}

func (s Store) cancelPairingRetryable(ctx context.Context, code []byte, deviceID string, token []byte, expectedVault string) error {
	if len(code) != 32 || len(token) != 32 || !pairingDeviceID.MatchString(deviceID) {
		return ErrUnauthorized
	}
	codeHash := sha256.Sum256(code)
	digest := sha256.New()
	digest.Write([]byte("jasync-pairing-cancellation-v1:"))
	digest.Write([]byte(deviceID))
	digest.Write(token)
	cancellationHash := digest.Sum(nil)
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err = migrations.VerifyForWrite(ctx, tx); err != nil {
		return err
	}
	var vaultID string
	err = tx.QueryRow(ctx, `SELECT vault_id::text FROM pairing_codes WHERE code_hash=$1`, codeHash[:]).Scan(&vaultID)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrUnauthorized
	}
	if err != nil {
		return err
	}
	if expectedVault != "" && vaultID != expectedVault {
		return ErrUnauthorized
	}
	var cursor int64
	if err = tx.QueryRow(ctx, `SELECT cursor FROM vaults WHERE id=$1 FOR UPDATE`, vaultID).Scan(&cursor); err != nil {
		return err
	}
	var consumed bool
	var stored []byte
	err = tx.QueryRow(ctx, `SELECT consumed_at IS NOT NULL,cancellation_hash FROM pairing_codes WHERE code_hash=$1 FOR UPDATE`, codeHash[:]).Scan(&consumed, &stored)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrUnauthorized
	}
	if err != nil {
		return err
	}
	if consumed {
		if stored == nil {
			return ErrConflict
		}
		if subtle.ConstantTimeCompare(stored, cancellationHash) != 1 {
			return ErrUnauthorized
		}
		return tx.Commit(ctx)
	}
	tag, err := tx.Exec(ctx, `UPDATE pairing_codes SET consumed_at=clock_timestamp(),cancellation_hash=$2 WHERE code_hash=$1 AND consumed_at IS NULL`, codeHash[:], cancellationHash)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrConflict
	}
	return tx.Commit(ctx)
}

// RedeemPairingRetryable binds an invitation to a client-generated device and
// credential. An identical replay can confirm the same active device, even
// after invitation expiry; it never creates or reactivates a second device.
// The experimental API exposes this separately from the legacy redemption.
func (s Store) RedeemPairingRetryable(ctx context.Context, code []byte, deviceID string, token []byte) (PairingResult, error) {
	return s.redeemPairingWithFolderSupport(ctx, code, deviceID, token, false, "")
}

// RedeemPairingForVault rejects a mismatched destination before consuming the
// invitation or creating a device, including on retries.
func (s Store) RedeemPairingForVault(ctx context.Context, code []byte, deviceID string, token []byte, expectedVault string) (PairingResult, error) {
	if !pairingDeviceID.MatchString(expectedVault) {
		return PairingResult{}, ErrUnauthorized
	}
	return s.redeemPairingWithFolderSupport(ctx, code, deviceID, token, false, expectedVault)
}

// RedeemPairingWithFolderSupport is an experimental store primitive for a
// future client that can safely process the complete folder-v4 protocol. Its
// declaration is part of the immutable redemption receipt. It is not exposed
// by the current API and must not be used as an attestation.
func (s Store) RedeemPairingWithFolderSupport(ctx context.Context, code []byte, deviceID string, token []byte) (PairingResult, error) {
	return s.redeemPairingWithFolderSupport(ctx, code, deviceID, token, true, "")
}

func (s Store) redeemPairingWithFolderSupport(ctx context.Context, code []byte, deviceID string, token []byte, folderSupport bool, expectedVault string) (PairingResult, error) {
	if len(code) != 32 || len(token) != 32 || !pairingDeviceID.MatchString(deviceID) {
		return PairingResult{}, ErrUnauthorized
	}
	codeHash, tokenHash := sha256.Sum256(code), sha256.Sum256(token)
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return PairingResult{}, err
	}
	defer tx.Rollback(ctx)
	if err = migrations.VerifyForWrite(ctx, tx); err != nil {
		return PairingResult{}, err
	}
	var vaultID string
	err = tx.QueryRow(ctx, `SELECT vault_id::text FROM pairing_codes WHERE code_hash=$1`, codeHash[:]).Scan(&vaultID)
	if errors.Is(err, pgx.ErrNoRows) {
		return PairingResult{}, ErrUnauthorized
	}
	if err != nil {
		return PairingResult{}, err
	}
	if expectedVault != "" && vaultID != expectedVault {
		return PairingResult{}, ErrUnauthorized
	}
	var cursor int64
	if err = tx.QueryRow(ctx, `SELECT cursor FROM vaults WHERE id=$1 FOR UPDATE`, vaultID).Scan(&cursor); err != nil {
		return PairingResult{}, err
	}
	var issuer, redeemed string
	var consumed, unexpired, boundFolder bool
	err = tx.QueryRow(ctx, `SELECT issued_by::text,consumed_at IS NOT NULL,COALESCE(redeemed_device_id::text,''),expires_at>clock_timestamp(),COALESCE(redeemed_folder_v4,false) FROM pairing_codes WHERE code_hash=$1 FOR UPDATE`, codeHash[:]).Scan(&issuer, &consumed, &redeemed, &unexpired, &boundFolder)
	if errors.Is(err, pgx.ErrNoRows) {
		return PairingResult{}, ErrUnauthorized
	}
	if err != nil {
		return PairingResult{}, err
	}
	if consumed {
		if redeemed != deviceID || boundFolder != folderSupport {
			return PairingResult{}, ErrUnauthorized
		}
		var stored []byte
		var declared bool
		err = tx.QueryRow(ctx, `SELECT token_hash,COALESCE(folder_v4_supported,false) FROM devices WHERE vault_id=$1 AND id=$2 AND revoked_at IS NULL`, vaultID, deviceID).Scan(&stored, &declared)
		if errors.Is(err, pgx.ErrNoRows) {
			return PairingResult{}, ErrUnauthorized
		}
		if err != nil {
			return PairingResult{}, err
		}
		if subtle.ConstantTimeCompare(stored, tokenHash[:]) != 1 || (folderSupport && !declared) {
			return PairingResult{}, ErrUnauthorized
		}
		if err = tx.Commit(ctx); err != nil {
			return PairingResult{}, err
		}
		return PairingResult{VaultID: vaultID, DeviceID: deviceID}, nil
	}
	if !unexpired {
		return PairingResult{}, ErrUnauthorized
	}
	var active bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM devices WHERE id=$1 AND vault_id=$2 AND revoked_at IS NULL)`, issuer, vaultID).Scan(&active); err != nil {
		return PairingResult{}, err
	}
	if !active {
		return PairingResult{}, ErrUnauthorized
	}
	var inserted string
	err = tx.QueryRow(ctx, `INSERT INTO devices(id,vault_id,token_hash,folder_v4_supported) VALUES($1,$2,$3,CASE WHEN $4 THEN true ELSE NULL END) ON CONFLICT DO NOTHING RETURNING id::text`, deviceID, vaultID, tokenHash[:], folderSupport).Scan(&inserted)
	if errors.Is(err, pgx.ErrNoRows) {
		return PairingResult{}, ErrUnauthorized
	}
	if err != nil {
		return PairingResult{}, err
	}
	tag, err := tx.Exec(ctx, `UPDATE pairing_codes SET consumed_at=clock_timestamp(),redeemed_device_id=$2,redeemed_folder_v4=CASE WHEN $3 THEN true ELSE NULL END WHERE code_hash=$1 AND consumed_at IS NULL AND expires_at>clock_timestamp()`, codeHash[:], deviceID, folderSupport)
	if err != nil {
		return PairingResult{}, err
	}
	if tag.RowsAffected() != 1 {
		return PairingResult{}, ErrUnauthorized
	}
	if err = tx.Commit(ctx); err != nil {
		return PairingResult{}, err
	}
	return PairingResult{VaultID: vaultID, DeviceID: deviceID}, nil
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
