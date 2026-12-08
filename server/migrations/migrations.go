// Package migrations applies versioned, transactional experimental migrations.
package migrations

import (
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
)

//go:embed 001_initial.sql
var initial string

//go:embed 002_recovery.sql
var recovery string

//go:embed 003_ciphertext_quota.sql
var ciphertextQuota string

//go:embed 004_cancelled_operations.sql
var cancelledOperations string

//go:embed 005_operation_dispositions.sql
var operationDispositions string

//go:embed 006_immutable_operation_history.sql
var immutableOperationHistory string

type DB interface {
	Begin(context.Context) (pgx.Tx, error)
}

func migrationVersions() []string {
	return []string{initial, recovery, ciphertextQuota, cancelledOperations, operationDispositions, immutableOperationHistory}
}

// Verify is read-only: a server must not advertise features against an
// absent, older, modified or newer migration history. It never applies DDL.
func Verify(ctx context.Context, db DB) error {
	tx, err := db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock_shared(745491231407)`); err != nil {
		return err
	}
	versions := migrationVersions()
	var count int
	if err = tx.QueryRow(ctx, `SELECT count(*) FROM jasync_schema_migrations`).Scan(&count); err != nil {
		return err
	}
	if count != len(versions) {
		return errors.New("database migration history is not current")
	}
	for index, sql := range versions {
		digest := sha256.Sum256([]byte(strings.ReplaceAll(sql, "\r\n", "\n")))
		var stored []byte
		if err = tx.QueryRow(ctx, `SELECT checksum FROM jasync_schema_migrations WHERE version=$1`, index+1).Scan(&stored); err != nil {
			return err
		}
		if !bytes.Equal(stored, digest[:]) {
			return errors.New("database migration history does not match binary")
		}
	}
	return tx.Commit(ctx)
}

// Apply refuses unmanaged existing Jasync tables instead of adopting them.
// A changed or unknown migration ledger is rejected; no data is dropped.
func Apply(ctx context.Context, db DB) error {
	tx, err := db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(745491231407)`); err != nil {
		return err
	}
	var ledger bool
	err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relname='jasync_schema_migrations' AND c.relkind IN ('r','p'))`).Scan(&ledger)
	if err != nil {
		return err
	}
	if !ledger {
		var occupied bool
		err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relname=ANY($1))`, []string{"vaults", "devices", "pairing_codes", "revisions", "files", "operations", "vault_recovery_envelopes", "cancelled_operations", "operation_dispositions"}).Scan(&occupied)
		if err != nil {
			return err
		}
		if occupied {
			return errors.New("unmanaged Jasync tables exist; refusing migration")
		}
		if _, err = tx.Exec(ctx, `CREATE TABLE jasync_schema_migrations (version integer PRIMARY KEY, checksum bytea NOT NULL CHECK (octet_length(checksum)=32), applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
			return err
		}
	}
	var count int
	if err = tx.QueryRow(ctx, `SELECT count(*) FROM jasync_schema_migrations`).Scan(&count); err != nil {
		return err
	}
	versions := migrationVersions()
	if count > len(versions) {
		return errors.New("unknown migration history")
	}
	if ledger && count == 0 {
		return errors.New("empty migration ledger; refusing migration")
	}
	for index, sql := range versions {
		canonical := strings.ReplaceAll(sql, "\r\n", "\n")
		digest := sha256.Sum256([]byte(canonical))
		version := index + 1
		if index < count {
			var stored []byte
			err = tx.QueryRow(ctx, `SELECT checksum FROM jasync_schema_migrations WHERE version=$1`, version).Scan(&stored)
			if errors.Is(err, pgx.ErrNoRows) {
				return errors.New("migration history has a gap")
			}
			if err != nil {
				return err
			}
			if !bytes.Equal(stored, digest[:]) {
				return errors.New("migration history does not match binary")
			}
			continue
		}
		if _, err = tx.Exec(ctx, canonical); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO jasync_schema_migrations(version,checksum) VALUES($1,$2)`, version, digest[:]); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
