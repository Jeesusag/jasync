package main

import (
	"context"
	"errors"
	"fmt"
	"regexp"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/internal/dbrole"
	"jasync/server/migrations"
)

var apiRolePattern = regexp.MustCompile(`^[a-z][a-z0-9_]{0,30}$`)

// grantAPIPrivileges only grants to a separately created, non-owning login.
// It never creates roles, changes passwords, revokes existing grants or
// modifies unrelated databases. The operator must audit other privileges.
func grantAPIPrivileges(ctx context.Context, pool *pgxpool.Pool, role string) error {
	if !apiRolePattern.MatchString(role) {
		return errors.New("invalid API role")
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err = migrations.VerifyForWrite(ctx, tx); err != nil {
		return err
	}
	var schema string
	if err = tx.QueryRow(ctx, `SELECT current_schema()`).Scan(&schema); err != nil {
		return err
	}
	var current string
	if err = tx.QueryRow(ctx, `SELECT current_user`).Scan(&current); err != nil {
		return err
	}
	if current == role {
		return errors.New("API role must differ from the grantor")
	}
	if err = dbrole.Safe(ctx, tx, role); err != nil {
		return err
	}
	qrole := pgx.Identifier{role}.Sanitize()
	tables := func(names ...string) string {
		result := ""
		for i, name := range names {
			if i > 0 {
				result += ","
			}
			result += pgx.Identifier{schema, name}.Sanitize()
		}
		return result
	}
	statements := []string{
		fmt.Sprintf("GRANT USAGE ON SCHEMA %s TO %s", pgx.Identifier{schema}.Sanitize(), qrole),
		fmt.Sprintf("GRANT SELECT ON TABLE %s TO %s", tables("jasync_schema_migrations", "vaults", "devices", "pairing_codes", "revisions", "files", "operations", "vault_recovery_envelopes", "cancelled_operations", "operation_dispositions"), qrole),
		fmt.Sprintf("GRANT INSERT ON TABLE %s TO %s", tables("devices", "revisions", "files", "operations", "vault_recovery_envelopes", "cancelled_operations", "operation_dispositions"), qrole),
		fmt.Sprintf("GRANT UPDATE (cursor,stored_ciphertext_bytes) ON TABLE %s TO %s", tables("vaults"), qrole),
		fmt.Sprintf("GRANT UPDATE (current_cursor) ON TABLE %s TO %s", tables("files"), qrole),
		fmt.Sprintf("GRANT UPDATE (consumed_at,redeemed_device_id,cancellation_hash,redeemed_folder_v4) ON TABLE %s TO %s", tables("pairing_codes"), qrole),
		fmt.Sprintf("GRANT UPDATE (folder_v4_supported) ON TABLE %s TO %s", tables("devices"), qrole),
	}
	for _, statement := range statements {
		if _, err = tx.Exec(ctx, statement); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
