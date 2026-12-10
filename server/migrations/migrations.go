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

//go:embed 007_device_folder_capability.sql
var deviceFolderCapability string

//go:embed 008_pairing_consumption_guard.sql
var pairingConsumptionGuard string

//go:embed 009_pairing_retry_binding.sql
var pairingRetryBinding string

//go:embed 010_pairing_cancellation.sql
var pairingCancellation string

//go:embed 011_folder_capability_fence.sql
var folderCapabilityFence string

//go:embed 012_pairing_folder_support.sql
var pairingFolderSupport string

//go:embed 013_authenticated_revision_format.sql
var authenticatedRevisionFormat string

//go:embed 014_vault_cursor_write_fence.sql
var vaultCursorWriteFence string

//go:embed 015_v2_content_cursor_fence.sql
var v2ContentCursorFence string

//go:embed 016_vault_access_disables.sql
var vaultAccessDisables string

//go:embed 017_recovery_integrity.sql
var recoveryIntegrity string

//go:embed 018_recovery_history_guard.sql
var recoveryHistoryGuard string

type DB interface {
	Begin(context.Context) (pgx.Tx, error)
}

func migrationVersions() []string {
	return []string{initial, recovery, ciphertextQuota, cancelledOperations, operationDispositions, immutableOperationHistory, deviceFolderCapability, pairingConsumptionGuard, pairingRetryBinding, pairingCancellation, folderCapabilityFence, pairingFolderSupport, authenticatedRevisionFormat, vaultCursorWriteFence, v2ContentCursorFence, vaultAccessDisables, recoveryIntegrity, recoveryHistoryGuard}
}

// The migration text is the source of truth for these functions. PostgreSQL
// stores the literal PL/pgSQL body in pg_proc.prosrc, including whitespace.
func expectedFunctionBody(sql, name string) (string, error) {
	sql = strings.ReplaceAll(sql, "\r\n", "\n")
	marker := "CREATE FUNCTION " + name + "() RETURNS trigger LANGUAGE plpgsql AS $$"
	if strings.Count(sql, marker) != 1 {
		return "", errors.New("invalid embedded function definition")
	}
	start := strings.Index(sql, marker) + len(marker)
	end := strings.Index(sql[start:], "$$;")
	if end < 0 {
		return "", errors.New("invalid embedded function definition")
	}
	return sql[start : start+end], nil
}

// Verify is read-only: a server must not advertise features against an
// absent, older, modified or newer migration history. It never applies DDL.
func Verify(ctx context.Context, db DB) error {
	tx, err := db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err = verifyInTransaction(ctx, tx, false); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// VerifyForWrite holds table locks until the caller's transaction ends. The
// locks conflict with disabling or replacing triggers, while remaining
// compatible with other ordinary writers. The caller owns commit/rollback.
func VerifyForWrite(ctx context.Context, tx pgx.Tx) error {
	return verifyInTransaction(ctx, tx, true)
}

func verifyInTransaction(ctx context.Context, tx pgx.Tx, writing bool) error {
	var err error
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock_shared(745491231407)`); err != nil {
		return err
	}
	if writing {
		if _, err = tx.Exec(ctx, `LOCK TABLE revisions, cancelled_operations, operation_dispositions, operations, vault_recovery_envelopes IN ROW EXCLUSIVE MODE`); err != nil {
			return err
		}
		// A no-row update acquires ROW EXCLUSIVE while using the API role's
		// column-scoped privilege. ACCESS SHARE alone does not block disabling
		// a trigger, and LOCK TABLE requires a broader table-level privilege.
		if _, err = tx.Exec(ctx, `UPDATE pairing_codes SET consumed_at=consumed_at WHERE false`); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `UPDATE vaults SET cursor=cursor WHERE false`); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `UPDATE devices SET folder_v4_supported=folder_v4_supported WHERE false`); err != nil {
			return err
		}
	}
	versions := migrationVersions()
	rows, err := tx.Query(ctx, `SELECT version,checksum FROM jasync_schema_migrations ORDER BY version`)
	if err != nil {
		return err
	}
	index := 0
	for rows.Next() {
		if index >= len(versions) {
			rows.Close()
			return errors.New("database migration history is not current")
		}
		var version int
		var stored []byte
		if err = rows.Scan(&version, &stored); err != nil {
			rows.Close()
			return err
		}
		sql := versions[index]
		digest := sha256.Sum256([]byte(strings.ReplaceAll(sql, "\r\n", "\n")))
		if version != index+1 || !bytes.Equal(stored, digest[:]) {
			rows.Close()
			return errors.New("database migration history does not match binary")
		}
		index++
	}
	if err = rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	if index != len(versions) {
		return errors.New("database migration history is not current")
	}
	var capabilityColumn bool
	err = tx.QueryRow(ctx, `SELECT EXISTS (
	 SELECT 1 FROM pg_catalog.pg_namespace n
	 JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname='devices' AND c.relkind='r'
	 JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attname='folder_v4_supported'
	 WHERE n.nspname=current_schema() AND a.atttypid='pg_catalog.bool'::regtype
	 AND a.attnum>0 AND NOT a.attisdropped AND NOT a.attnotnull AND NOT a.atthasdef
	 AND a.attidentity='' AND a.attgenerated='')`).Scan(&capabilityColumn)
	if err != nil {
		return err
	}
	if !capabilityColumn {
		return errors.New("device capability column is missing or unsafe")
	}
	var folderFence bool
	err = tx.QueryRow(ctx, `SELECT EXISTS (
	 SELECT 1 FROM pg_catalog.pg_namespace n
	 JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname='vaults' AND c.relkind='r'
	 JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attname='folder_v4_enabled'
	 JOIN pg_catalog.pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
	 WHERE n.nspname=current_schema() AND a.atttypid='pg_catalog.bool'::regtype
	 AND a.attnum>0 AND NOT a.attisdropped AND a.attnotnull AND a.atthasdef
	 AND a.attidentity='' AND a.attgenerated='' AND pg_catalog.pg_get_expr(d.adbin,d.adrelid)='false')`).Scan(&folderFence)
	if err != nil {
		return err
	}
	if !folderFence {
		return errors.New("folder capability fence is missing or unsafe")
	}
	var revisionFormat bool
	err = tx.QueryRow(ctx, `SELECT EXISTS (
	 SELECT 1 FROM pg_catalog.pg_namespace n
	 JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname='revisions' AND c.relkind='r'
	 JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attname='payload_format'
	 WHERE n.nspname=current_schema() AND a.atttypid='pg_catalog.int2'::regtype
	 AND a.attnum>0 AND NOT a.attisdropped AND NOT a.attnotnull AND NOT a.atthasdef
	 AND a.attidentity='' AND a.attgenerated=''
	 AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid=c.oid AND k.conname='jasync_revision_format_valid' AND k.contype='c' AND k.convalidated
	 AND pg_catalog.pg_get_constraintdef(k.oid)='CHECK ((((protocol_version = 1) AND (payload_format IS NULL)) OR ((protocol_version = 2) AND (payload_format IS NOT NULL) AND ((payload_format >= 1) AND (payload_format <= 4)))))'))`).Scan(&revisionFormat)
	if err != nil {
		return err
	}
	if !revisionFormat {
		return errors.New("authenticated revision format is missing or unsafe")
	}
	var revisionCursor bool
	err = tx.QueryRow(ctx, `SELECT EXISTS (
	 SELECT 1 FROM pg_catalog.pg_namespace n
	 JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname='revisions' AND c.relkind='r'
	 JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attname='expected_vault_cursor'
	 WHERE n.nspname=current_schema() AND a.atttypid='pg_catalog.int8'::regtype
	 AND a.attnum>0 AND NOT a.attisdropped AND NOT a.attnotnull AND NOT a.atthasdef
	 AND a.attidentity='' AND a.attgenerated='')`).Scan(&revisionCursor)
	if err != nil {
		return err
	}
	if !revisionCursor {
		return errors.New("revision cursor fence column is missing or unsafe")
	}
	var pairingBinding bool
	err = tx.QueryRow(ctx, `SELECT EXISTS (
	 SELECT 1 FROM pg_catalog.pg_namespace n
	 JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname='pairing_codes' AND c.relkind='r'
	 JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attname='redeemed_device_id'
	 WHERE n.nspname=current_schema() AND a.atttypid='pg_catalog.uuid'::regtype
	 AND a.attnum>0 AND NOT a.attisdropped AND NOT a.attnotnull AND NOT a.atthasdef
	 AND a.attidentity='' AND a.attgenerated=''
	 AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid=c.oid AND k.conname='jasync_pairing_redeemed_device_fk' AND k.contype='f' AND k.convalidated
	   AND pg_catalog.pg_get_constraintdef(k.oid)='FOREIGN KEY (vault_id, redeemed_device_id) REFERENCES devices(vault_id, id)')
	 AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid=c.oid AND k.conname='jasync_pairing_redeemed_requires_consumption' AND k.contype='c' AND k.convalidated
	   AND pg_catalog.pg_get_constraintdef(k.oid)='CHECK (((redeemed_device_id IS NULL) OR (consumed_at IS NOT NULL)))'))`).Scan(&pairingBinding)
	if err != nil {
		return err
	}
	if !pairingBinding {
		return errors.New("pairing retry binding is missing or unsafe")
	}
	var pairingCancellationColumn bool
	err = tx.QueryRow(ctx, `SELECT EXISTS (
	 SELECT 1 FROM pg_catalog.pg_namespace n
	 JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname='pairing_codes' AND c.relkind='r'
	 JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attname='cancellation_hash'
	 WHERE n.nspname=current_schema() AND a.atttypid='pg_catalog.bytea'::regtype
	 AND a.attnum>0 AND NOT a.attisdropped AND NOT a.attnotnull AND NOT a.atthasdef
	 AND a.attidentity='' AND a.attgenerated=''
	 AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid=c.oid AND k.conname='jasync_pairing_cancellation_valid' AND k.contype='c' AND k.convalidated
	   AND pg_catalog.pg_get_constraintdef(k.oid)='CHECK (((cancellation_hash IS NULL) OR ((consumed_at IS NOT NULL) AND (redeemed_device_id IS NULL) AND (octet_length(cancellation_hash) = 32))))'))`).Scan(&pairingCancellationColumn)
	if err != nil {
		return err
	}
	if !pairingCancellationColumn {
		return errors.New("pairing cancellation receipt is missing or unsafe")
	}
	var pairingFolderColumn bool
	err = tx.QueryRow(ctx, `SELECT EXISTS (
	 SELECT 1 FROM pg_catalog.pg_namespace n
	 JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname='pairing_codes' AND c.relkind='r'
	 JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attname='redeemed_folder_v4'
	 WHERE n.nspname=current_schema() AND a.atttypid='pg_catalog.bool'::regtype
	 AND a.attnum>0 AND NOT a.attisdropped AND NOT a.attnotnull AND NOT a.atthasdef
	 AND a.attidentity='' AND a.attgenerated=''
	 AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid=c.oid AND k.conname='jasync_pairing_folder_support_valid' AND k.contype='c' AND k.convalidated
	   AND pg_catalog.pg_get_constraintdef(k.oid)='CHECK (((redeemed_folder_v4 IS NULL) OR (redeemed_folder_v4 AND (consumed_at IS NOT NULL) AND (redeemed_device_id IS NOT NULL))))'))`).Scan(&pairingFolderColumn)
	if err != nil {
		return err
	}
	if !pairingFolderColumn {
		return errors.New("pairing folder capability binding is missing or unsafe")
	}
	// Check the critical trigger wiring, firing modes and uniqueness guard in
	// the active schema. Privileged concurrent DDL or data changes still require
	// operational controls and an independent security audit.
	var triggerCount int
	err = tx.QueryRow(ctx, `
		WITH expected(table_name, trigger_name, function_name, trigger_type) AS (VALUES
		 ('revisions','jasync_v2_content_cursor_guard','jasync_guard_v2_content_cursor',7),
		 ('revisions','jasync_revision_cursor_guard','jasync_guard_revision_cursor',7),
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
		 ('operations','jasync_no_truncate_operations','jasync_reject_history_mutation',34),
		 ('vault_recovery_envelopes','jasync_initial_recovery_guard','jasync_guard_initial_recovery_with_history',7),
		 ('vault_recovery_envelopes','jasync_immutable_recovery','jasync_reject_history_mutation',27),
		 ('vault_recovery_envelopes','jasync_no_truncate_recovery','jasync_reject_history_mutation',34),
		 ('pairing_codes','jasync_immutable_pairing_consumption','jasync_guard_pairing_consumption',19),
		 ('pairing_codes','jasync_immutable_pairing_binding','jasync_guard_pairing_binding',19),
		 ('pairing_codes','jasync_immutable_pairing_cancellation','jasync_guard_pairing_cancellation',19),
		 ('vaults','jasync_folder_activation_guard','jasync_guard_folder_activation',23),
		 ('devices','jasync_folder_device_guard','jasync_guard_folder_device',23),
		 ('pairing_codes','jasync_immutable_pairing_folder_support','jasync_guard_pairing_folder_support',19)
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
	if triggerCount != 22 {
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
	definitions := map[string]string{
		"jasync_account_ciphertext":                  ciphertextQuota,
		"jasync_reserve_revision_operation":          operationDispositions,
		"jasync_reserve_cancelled_operation":         operationDispositions,
		"jasync_reject_history_mutation":             immutableOperationHistory,
		"jasync_guard_pairing_consumption":           pairingConsumptionGuard,
		"jasync_guard_revision_cursor":               vaultCursorWriteFence,
		"jasync_guard_v2_content_cursor":             v2ContentCursorFence,
		"jasync_guard_pairing_binding":               pairingRetryBinding,
		"jasync_guard_pairing_cancellation":          pairingCancellation,
		"jasync_guard_folder_activation":             folderCapabilityFence,
		"jasync_guard_folder_device":                 folderCapabilityFence,
		"jasync_guard_pairing_folder_support":        pairingFolderSupport,
		"jasync_guard_initial_recovery_with_history": recoveryHistoryGuard,
	}
	expected := make(map[string]string, len(definitions))
	names := make([]string, 0, len(definitions))
	for name, sql := range definitions {
		body, err := expectedFunctionBody(sql, name)
		if err != nil {
			return err
		}
		expected[name] = body
		names = append(names, name)
	}
	functionRows, err := tx.Query(ctx, `SELECT p.proname,p.prosrc FROM pg_catalog.pg_proc p
		JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
		JOIN pg_catalog.pg_language l ON l.oid=p.prolang
		WHERE n.nspname=current_schema() AND p.proname=ANY($1)
		AND p.pronargs=0 AND p.prorettype='pg_catalog.trigger'::regtype
		AND p.prokind='f' AND l.lanname='plpgsql' AND p.provolatile='v'
		AND NOT p.prosecdef AND NOT p.proisstrict AND NOT p.proleakproof
		AND p.proconfig IS NULL AND p.probin IS NULL`, names)
	if err != nil {
		return err
	}
	seen := make(map[string]bool, len(expected))
	for functionRows.Next() {
		var name, body string
		if err = functionRows.Scan(&name, &body); err != nil {
			functionRows.Close()
			return err
		}
		want, ok := expected[name]
		if !ok || seen[name] || body != want {
			functionRows.Close()
			return errors.New("database integrity function differs from migration")
		}
		seen[name] = true
	}
	if err = functionRows.Err(); err != nil {
		functionRows.Close()
		return err
	}
	functionRows.Close()
	if len(seen) != len(expected) {
		return errors.New("database integrity function is missing or misconfigured")
	}
	return nil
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
