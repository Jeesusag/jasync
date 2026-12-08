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
	// Check the critical trigger wiring, firing modes and uniqueness guard in
	// the active schema. This detects common accidental DDL changes, not a
	// malicious administrator replacing function bodies or modifying data.
	var triggerCount int
	err = tx.QueryRow(ctx, `
		WITH expected(table_name, trigger_name, function_name, trigger_type) AS (VALUES
		 ('revisions','jasync_count_revision_bytes','jasync_account_ciphertext',5),
		 ('revisions','jasync_reserve_revision_operation','jasync_reserve_revision_operation',7),
		 ('cancelled_operations','jasync_reserve_cancelled_operation','jasync_reserve_cancelled_operation',7),
		 ('revisions','jasync_immutable_revisions','jasync_reject_history_mutation',27),
		 ('revisions','jasync_no_truncate_revisions','jasync_reject_history_mutation',34),
		 ('cancelled_operations','jasync_immutable_cancellations','jasync_reject_history_mutation',27),
		 ('cancelled_operations','jasync_no_truncate_cancellations','jasync_reject_history_mutation',34),
		 ('operation_dispositions','jasync_immutable_dispositions','jasync_reject_history_mutation',27),
		 ('operation_dispositions','jasync_no_truncate_dispositions','jasync_reject_history_mutation',34),
		 ('operations','jasync_immutable_operations','jasync_reject_history_mutation',27),
		 ('operations','jasync_no_truncate_operations','jasync_reject_history_mutation',34)
		)
		SELECT count(*) FROM expected e
		JOIN pg_catalog.pg_namespace n ON n.nspname=current_schema()
		JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname=e.table_name AND c.relkind='r'
		JOIN pg_catalog.pg_trigger t ON t.tgrelid=c.oid AND t.tgname=e.trigger_name
		JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid AND p.pronamespace=n.oid AND p.proname=e.function_name
		WHERE NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND t.tgtype=e.trigger_type
		AND current_setting('session_replication_role') IN ('origin','local')`).Scan(&triggerCount)
	if err != nil {
		return err
	}
	if triggerCount != 11 {
		return errors.New("database integrity triggers are missing or disabled")
	}
	var primaryKey bool
	err = tx.QueryRow(ctx, `
		SELECT EXISTS (
		 SELECT 1 FROM pg_catalog.pg_namespace n
		 JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname='operation_dispositions' AND c.relkind='r'
		 JOIN pg_catalog.pg_constraint k ON k.conrelid=c.oid AND k.contype='p' AND k.convalidated
		 JOIN pg_catalog.pg_index i ON i.indexrelid=k.conindid AND i.indisunique AND i.indisvalid AND i.indisready
		 WHERE n.nspname=current_schema() AND
		 (SELECT array_agg(a.attname::text ORDER BY cols.ord)
		  FROM unnest(k.conkey) WITH ORDINALITY AS cols(attnum,ord)
		  JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum=cols.attnum)
		 = ARRAY['vault_id','operation_id']::text[]
		)`).Scan(&primaryKey)
	if err != nil {
		return err
	}
	if !primaryKey {
		return errors.New("database operation uniqueness guard is missing")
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
