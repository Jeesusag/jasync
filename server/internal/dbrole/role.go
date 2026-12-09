// Package dbrole checks the PostgreSQL role used by the experimental API.
package dbrole

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

type DB interface {
	Begin(context.Context) (pgx.Tx, error)
}

// Safe checks the relevant current-schema permissions without changing them.
// It cannot audit all other databases, objects or future administrative grants.
func Safe(ctx context.Context, tx pgx.Tx, role string) error {
	var safe bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM pg_catalog.pg_roles r
		JOIN pg_catalog.pg_namespace n ON n.nspname=current_schema()
		JOIN pg_catalog.pg_database d ON d.datname=current_database()
		WHERE r.rolname=$1 AND r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolcreatedb
		AND NOT r.rolcreaterole AND NOT r.rolreplication AND NOT r.rolbypassrls
		AND r.oid<>n.nspowner AND r.oid<>d.datdba
		AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid)
		AND NOT pg_catalog.has_database_privilege(r.oid,d.oid,'CREATE')
		AND NOT pg_catalog.has_schema_privilege(r.oid,n.oid,'CREATE')
		AND NOT pg_catalog.has_schema_privilege(r.oid,n.oid,'USAGE WITH GRANT OPTION')
		AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relnamespace=n.oid AND c.relowner=r.oid)
		AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.pronamespace=n.oid AND p.proowner=r.oid)
		AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relnamespace=n.oid AND c.relname='vault_access_disables'
		 AND (pg_catalog.has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES,MAINTAIN')
		 OR pg_catalog.has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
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
		          OR (c.relname='pairing_codes' AND a.attname IN ('consumed_at','redeemed_device_id','cancellation_hash','redeemed_folder_v4'))
		          OR (c.relname='devices' AND a.attname='folder_v4_supported'))))
		)
	)`, role).Scan(&safe)
	if err != nil {
		return err
	}
	if !safe {
		return errors.New("API role is missing or has unsafe privileges")
	}
	return nil
}

// VerifyCurrent refuses administrative or switched sessions and checks that
// the required table and column privileges exist before starting the API.
func VerifyCurrent(ctx context.Context, db DB, expected string) error {
	tx, err := db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var current, session string
	if err = tx.QueryRow(ctx, `SELECT current_user,session_user`).Scan(&current, &session); err != nil {
		return err
	}
	if current != session {
		return errors.New("switched database role is not permitted")
	}
	if expected != "" && current != expected {
		return errors.New("database role differs from configured API role")
	}
	if err = Safe(ctx, tx, current); err != nil {
		return err
	}
	var complete bool
	err = tx.QueryRow(ctx, `SELECT pg_catalog.has_schema_privilege(current_user,current_schema(),'USAGE')
		AND NOT EXISTS (
		 SELECT 1 FROM (VALUES ('jasync_schema_migrations'),('vaults'),('devices'),('pairing_codes'),('revisions'),('files'),('operations'),('vault_recovery_envelopes'),('cancelled_operations'),('operation_dispositions')) AS required(name)
		 WHERE NOT pg_catalog.has_table_privilege(current_user,format('%I.%I',current_schema(),required.name),'SELECT'))
		AND NOT EXISTS (
		 SELECT 1 FROM (VALUES ('devices'),('revisions'),('files'),('operations'),('vault_recovery_envelopes'),('cancelled_operations'),('operation_dispositions')) AS required(name)
		 WHERE NOT pg_catalog.has_table_privilege(current_user,format('%I.%I',current_schema(),required.name),'INSERT'))
		AND pg_catalog.has_column_privilege(current_user,format('%I.vaults',current_schema()),'cursor','UPDATE')
		AND pg_catalog.has_column_privilege(current_user,format('%I.vaults',current_schema()),'stored_ciphertext_bytes','UPDATE')
		AND pg_catalog.has_column_privilege(current_user,format('%I.files',current_schema()),'current_cursor','UPDATE')
		AND pg_catalog.has_column_privilege(current_user,format('%I.pairing_codes',current_schema()),'consumed_at','UPDATE')
		AND pg_catalog.has_column_privilege(current_user,format('%I.pairing_codes',current_schema()),'redeemed_device_id','UPDATE')
		AND pg_catalog.has_column_privilege(current_user,format('%I.pairing_codes',current_schema()),'cancellation_hash','UPDATE')
		AND pg_catalog.has_column_privilege(current_user,format('%I.pairing_codes',current_schema()),'redeemed_folder_v4','UPDATE')
		AND pg_catalog.has_column_privilege(current_user,format('%I.devices',current_schema()),'folder_v4_supported','UPDATE')`).Scan(&complete)
	if err != nil {
		return err
	}
	if !complete {
		return errors.New("API role privileges are incomplete")
	}
	return tx.Commit(ctx)
}
