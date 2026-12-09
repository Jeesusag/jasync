package store

import (
	"context"
	"crypto/sha256"

	"jasync/server/migrations"
)

// Bootstrap creates a vault and its first device atomically. This is an
// operator-only operation: whoever can connect with this DB role is trusted.
func (s Store) Bootstrap(ctx context.Context, vaultID, deviceID string, token []byte) error {
	if len(token) != 32 {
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
	if _, err = tx.Exec(ctx, `INSERT INTO vaults(id) VALUES($1)`, vaultID); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES($1,$2,$3)`, deviceID, vaultID, hash[:]); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
