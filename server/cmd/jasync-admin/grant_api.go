package main

import (
	"context"
	"errors"
	"fmt"
	"regexp"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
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
	var safe bool
	err = tx.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM pg_catalog.pg_roles r
		JOIN pg_catalog.pg_namespace n ON n.nspname=current_schema()
		JOIN pg_catalog.pg_database d ON d.datname=current_database()
		WHERE r.rolname=$1 AND r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolcreatedb
		AND NOT r.rolcreaterole AND NOT r.rolreplication AND NOT r.rolbypassrls
		AND r.rolname<>current_user AND r.oid<>n.nspowner AND r.oid<>d.datdba
		AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid)
		AND NOT pg_catalog.has_schema_privilege(r.oid,n.oid,'CREATE')
		AND NOT pg_catalog.has_schema_privilege(r.oid,n.oid,'USAGE WITH GRANT OPTION')
		AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relnamespace=n.oid AND c.relowner=r.oid)
		AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.pronamespace=n.oid AND p.proowner=r.oid)
		AND NOT EXISTS (
		 SELECT 1 FROM pg_catalog.pg_class c WHERE c.relnamespace=n.oid
		 AND c.relname IN ('jasync_schema_migrations','vaults','devices','pairing_codes','revisions','files','operations','vault_recovery_envelopes','cancelled_operations','operation_dispositions')
		 AND (pg_catalog.has_table_privilege(r.oid,c.oid,'DELETE,TRUNCATE,TRIGGER,REFERENCES,MAINTAIN')
		      OR pg_catalog.has_table_privilege(r.oid,c.oid,'SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
		      OR pg_catalog.has_any_column_privilege(r.oid,c.oid,'SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,REFERENCES')
		      OR (c.relname IN ('jasync_schema_migrations','vaults','pairing_codes') AND pg_catalog.has_any_column_privilege(r.oid,c.oid,'INSERT'))
		      OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
		        AND pg_catalog.has_column_privilege(r.oid,c.oid,a.attnum,'UPDATE')
		        AND NOT ((c.relname='vaults' AND a.attname IN ('cursor','stored_ciphertext_bytes'))
		          OR (c.relname='files' AND a.attname='current_cursor')
		          OR (c.relname='pairing_codes' AND a.attname='consumed_at'))))
		)
	)`, role).Scan(&safe)
	if err != nil {
		return err
	}
	if !safe {
		return errors.New("API role is missing or has unsafe privileges")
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
		fmt.Sprintf("GRANT UPDATE (consumed_at) ON TABLE %s TO %s", tables("pairing_codes"), qrole),
	}
	for _, statement := range statements {
		if _, err = tx.Exec(ctx, statement); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
