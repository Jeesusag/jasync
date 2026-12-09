package migrations

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestCursorFencePreservesHistoricalV2AndRejectsOldWriters(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	name := make([]byte, 8)
	if _, err = rand.Read(name); err != nil {
		t.Fatal(err)
	}
	schema := "jasync_cursor_" + hex.EncodeToString(name)
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, err = conn.Exec(ctx, "CREATE SCHEMA "+quoted); err != nil {
		t.Fatal(err)
	}
	defer conn.Exec(context.Background(), "DROP SCHEMA "+quoted+" CASCADE")
	if _, err = conn.Exec(ctx, `SELECT set_config('search_path',$1,false)`, schema); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `CREATE TABLE jasync_schema_migrations(version integer PRIMARY KEY,checksum bytea NOT NULL CHECK(octet_length(checksum)=32),applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
		t.Fatal(err)
	}
	versions := migrationVersions()
	for i, sql := range versions[:13] {
		canonical := strings.ReplaceAll(sql, "\r\n", "\n")
		if _, err = conn.Exec(ctx, canonical); err != nil {
			t.Fatal(err)
		}
		digest := sha256.Sum256([]byte(canonical))
		if _, err = conn.Exec(ctx, `INSERT INTO jasync_schema_migrations(version,checksum) VALUES($1,$2)`, i+1, digest[:]); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = conn.Exec(ctx, `INSERT INTO vaults(id) VALUES('aa000000-0000-4000-8000-000000000001'); INSERT INTO devices(id,vault_id,token_hash) VALUES('aa000000-0000-4000-8000-000000000002','aa000000-0000-4000-8000-000000000001',decode(repeat('01',32),'hex'))`); err != nil {
		t.Fatal(err)
	}
	insert := `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,payload_format,nonce,ciphertext) VALUES('aa000000-0000-4000-8000-000000000001',$1,'aa000000-0000-4000-8000-000000000003',0,'aa000000-0000-4000-8000-000000000002',$2,'put',2,4,decode(repeat('00',12),'hex'),decode(repeat('00',16),'hex'))`
	if _, err = conn.Exec(ctx, insert, 1, "aa000000-0000-4000-8000-000000000004"); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `UPDATE vaults SET cursor=1 WHERE id='aa000000-0000-4000-8000-000000000001'`); err != nil {
		t.Fatal(err)
	}
	if err = Apply(ctx, conn); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err != nil {
		t.Fatal(err)
	}
	var preserved bool
	if err = conn.QueryRow(ctx, `SELECT expected_vault_cursor IS NULL FROM revisions WHERE cursor=1`).Scan(&preserved); err != nil || !preserved {
		t.Fatalf("historical precondition changed: %v", err)
	}
	if _, err = conn.Exec(ctx, insert, 2, "aa000000-0000-4000-8000-000000000005"); err == nil {
		t.Fatal("old writer bypassed cursor fence")
	}
	var reservations int
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM operation_dispositions`).Scan(&reservations); err != nil || reservations != 1 {
		t.Fatalf("failed write changed history: %d %v", reservations, err)
	}
}

func TestV2ContentFencePreservesOlderEdits(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	name := make([]byte, 8)
	if _, err = rand.Read(name); err != nil {
		t.Fatal(err)
	}
	schema := "jasync_v2cursor_" + hex.EncodeToString(name)
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, err = conn.Exec(ctx, "CREATE SCHEMA "+quoted); err != nil {
		t.Fatal(err)
	}
	defer conn.Exec(context.Background(), "DROP SCHEMA "+quoted+" CASCADE")
	if _, err = conn.Exec(ctx, `SELECT set_config('search_path',$1,false)`, schema); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `CREATE TABLE jasync_schema_migrations(version integer PRIMARY KEY,checksum bytea NOT NULL CHECK(octet_length(checksum)=32),applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
		t.Fatal(err)
	}
	for i, sql := range migrationVersions()[:14] {
		canonical := strings.ReplaceAll(sql, "\r\n", "\n")
		if _, err = conn.Exec(ctx, canonical); err != nil {
			t.Fatal(err)
		}
		digest := sha256.Sum256([]byte(canonical))
		if _, err = conn.Exec(ctx, `INSERT INTO jasync_schema_migrations(version,checksum) VALUES($1,$2)`, i+1, digest[:]); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = conn.Exec(ctx, `INSERT INTO vaults(id) VALUES('ab000000-0000-4000-8000-000000000001'); INSERT INTO devices(id,vault_id,token_hash) VALUES('ab000000-0000-4000-8000-000000000002','ab000000-0000-4000-8000-000000000001',decode(repeat('01',32),'hex'))`); err != nil {
		t.Fatal(err)
	}
	insert := `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,payload_format,nonce,ciphertext,expected_vault_cursor) VALUES('ab000000-0000-4000-8000-000000000001',$1,'ab000000-0000-4000-8000-000000000003',$2,'ab000000-0000-4000-8000-000000000002',$3,'put',2,1,decode(repeat('00',12),'hex'),decode(repeat('00',16),'hex'),$4)`
	if _, err = conn.Exec(ctx, insert, 1, 0, "ab000000-0000-4000-8000-000000000004", 0); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `UPDATE vaults SET cursor=1 WHERE id='ab000000-0000-4000-8000-000000000001'`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, insert, 2, 1, "ab000000-0000-4000-8000-000000000005", nil); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `UPDATE vaults SET cursor=2 WHERE id='ab000000-0000-4000-8000-000000000001'`); err != nil {
		t.Fatal(err)
	}
	if err = Apply(ctx, conn); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err != nil {
		t.Fatal(err)
	}
	var preserved bool
	if err = conn.QueryRow(ctx, `SELECT expected_vault_cursor IS NULL FROM revisions WHERE cursor=2`).Scan(&preserved); err != nil || !preserved {
		t.Fatalf("historical edit changed: %v", err)
	}
	for _, cut := range []any{nil, int64(1)} {
		if _, err = conn.Exec(ctx, insert, 3, 2, "ab000000-0000-4000-8000-000000000006", cut); err == nil {
			t.Fatalf("unsafe content edit accepted: %v", cut)
		}
	}
	if _, err = conn.Exec(ctx, insert, 3, 2, "ab000000-0000-4000-8000-000000000006", 2); err != nil {
		t.Fatalf("valid content cursor rejected: %v", err)
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE revisions DISABLE TRIGGER jasync_v2_content_cursor_guard`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("disabled content cursor guard accepted")
	}
}

func TestDeviceCapabilityMigrationPreservesUnknown(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	name := make([]byte, 8)
	if _, err = rand.Read(name); err != nil {
		t.Fatal(err)
	}
	schema := "jasync_capability_" + hex.EncodeToString(name)
	if _, err = conn.Exec(ctx, "CREATE SCHEMA "+pgx.Identifier{schema}.Sanitize()); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `SELECT set_config('search_path',$1,false)`, schema); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `CREATE TABLE jasync_schema_migrations(version integer PRIMARY KEY,checksum bytea NOT NULL CHECK(octet_length(checksum)=32),applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
		t.Fatal(err)
	}
	for i, sql := range []string{initial, recovery, ciphertextQuota, cancelledOperations, operationDispositions, immutableOperationHistory} {
		canonical := strings.ReplaceAll(sql, "\r\n", "\n")
		if _, err = conn.Exec(ctx, canonical); err != nil {
			t.Fatal(err)
		}
		digest := sha256.Sum256([]byte(canonical))
		if _, err = conn.Exec(ctx, `INSERT INTO jasync_schema_migrations(version,checksum) VALUES($1,$2)`, i+1, digest[:]); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = conn.Exec(ctx, `INSERT INTO vaults(id) VALUES('c1000000-0000-4000-8000-000000000001')`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES('c2000000-0000-4000-8000-000000000001','c1000000-0000-4000-8000-000000000001',decode(repeat('00',32),'hex'))`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,nonce,ciphertext) VALUES('c1000000-0000-4000-8000-000000000001',1,'c3000000-0000-4000-8000-000000000001',0,'c2000000-0000-4000-8000-000000000001','c4000000-0000-4000-8000-000000000001','put',1,decode(repeat('01',12),'hex'),decode(repeat('02',16),'hex'))`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO pairing_codes(code_hash,vault_id,issued_by,expires_at,consumed_at) VALUES(decode(repeat('11',32),'hex'),'c1000000-0000-4000-8000-000000000001','c2000000-0000-4000-8000-000000000001',clock_timestamp()+interval '10 minutes',clock_timestamp())`); err != nil {
		t.Fatal(err)
	}
	if err = Apply(ctx, conn); err != nil {
		t.Fatal(err)
	}
	var legacyIntact bool
	if err = conn.QueryRow(ctx, `SELECT protocol_version=1 AND payload_format IS NULL AND nonce=decode(repeat('01',12),'hex') AND ciphertext=decode(repeat('02',16),'hex') FROM revisions`).Scan(&legacyIntact); err != nil || !legacyIntact {
		t.Fatalf("historical revision changed: %v", err)
	}
	for _, row := range []struct {
		version int
		format  any
	}{{1, 1}, {2, nil}, {2, 0}, {2, 5}, {3, 1}} {
		_, err = conn.Exec(ctx, `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,payload_format,nonce,ciphertext) VALUES('c1000000-0000-4000-8000-000000000001',2,'c3000000-0000-4000-8000-000000000002',0,'c2000000-0000-4000-8000-000000000001','c4000000-0000-4000-8000-000000000002','put',$1,$2,decode(repeat('01',12),'hex'),decode(repeat('02',16),'hex'))`, row.version, row.format)
		if err == nil {
			t.Fatalf("invalid revision metadata accepted: version=%d", row.version)
		}
	}
	if _, err = conn.Exec(ctx, `UPDATE vaults SET cursor=1 WHERE id='c1000000-0000-4000-8000-000000000001'`); err != nil {
		t.Fatal(err)
	}
	insertV2 := `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,payload_format,nonce,ciphertext,expected_vault_cursor) VALUES('c1000000-0000-4000-8000-000000000001',2,'c3000000-0000-4000-8000-000000000002',0,'c2000000-0000-4000-8000-000000000001','c4000000-0000-4000-8000-000000000002','put',2,4,decode(repeat('01',12),'hex'),decode(repeat('02',16),'hex'),$1)`
	for _, cut := range []any{nil, int64(0), int64(2)} {
		if _, err = conn.Exec(ctx, insertV2, cut); err == nil {
			t.Fatalf("unsafe cursor accepted: %v", cut)
		}
	}
	if _, err = conn.Exec(ctx, insertV2, int64(1)); err != nil {
		t.Fatalf("valid v2 metadata rejected: %v", err)
	}
	var unknown bool
	if err = conn.QueryRow(ctx, `SELECT folder_v4_supported IS NULL FROM devices`).Scan(&unknown); err != nil || !unknown {
		t.Fatalf("existing device must remain unknown: %v", err)
	}
	if err = Verify(ctx, conn); err != nil {
		var definition string
		_ = conn.QueryRow(ctx, `SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='revisions'::regclass AND conname='jasync_revision_format_valid'`).Scan(&definition)
		t.Fatalf("%v; revision format constraint: %s", err, definition)
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE revisions DISABLE TRIGGER jasync_revision_cursor_guard`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("disabled cursor guard accepted")
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE revisions ENABLE TRIGGER jasync_revision_cursor_guard`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE revisions ALTER COLUMN expected_vault_cursor SET DEFAULT 0`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("cursor fence default accepted")
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE revisions ALTER COLUMN expected_vault_cursor DROP DEFAULT`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE revisions ALTER COLUMN payload_format SET DEFAULT 4`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("unsafe revision format default accepted")
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE revisions ALTER COLUMN payload_format DROP DEFAULT`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE revisions DROP CONSTRAINT jasync_revision_format_valid`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("missing revision format constraint accepted")
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE revisions ADD CONSTRAINT jasync_revision_format_valid CHECK ((protocol_version = 1 AND payload_format IS NULL) OR (protocol_version = 2 AND payload_format IS NOT NULL AND payload_format BETWEEN 1 AND 4))`); err != nil {
		t.Fatal(err)
	}
	var disabled bool
	if err = conn.QueryRow(ctx, `SELECT NOT folder_v4_enabled FROM vaults`).Scan(&disabled); err != nil || !disabled {
		t.Fatalf("existing vault must have folder activation disabled: %v", err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO vaults(id,folder_v4_enabled) VALUES('c1000000-0000-4000-8000-000000000002',true)`); err == nil {
		t.Fatal("new vault started with folder activation enabled")
	}
	var unbound bool
	if err = conn.QueryRow(ctx, `SELECT redeemed_device_id IS NULL FROM pairing_codes`).Scan(&unbound); err != nil || !unbound {
		t.Fatalf("legacy invitation must remain unbound: %v", err)
	}
	if _, err = conn.Exec(ctx, `UPDATE pairing_codes SET redeemed_device_id=issued_by WHERE code_hash=decode(repeat('11',32),'hex')`); err == nil {
		t.Fatal("legacy consumed invitation acquired a binding")
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE pairing_codes DISABLE TRIGGER jasync_immutable_pairing_binding`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("disabled pairing binding guard accepted")
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE pairing_codes ENABLE TRIGGER jasync_immutable_pairing_binding`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `UPDATE pairing_codes SET cancellation_hash=decode(repeat('22',32),'hex') WHERE code_hash=decode(repeat('11',32),'hex')`); err == nil {
		t.Fatal("legacy consumed invitation acquired a cancellation receipt")
	}
	if _, err = conn.Exec(ctx, `UPDATE pairing_codes SET redeemed_folder_v4=true WHERE code_hash=decode(repeat('11',32),'hex')`); err == nil {
		t.Fatal("legacy consumed invitation acquired a folder capability binding")
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE pairing_codes DISABLE TRIGGER jasync_immutable_pairing_folder_support`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("disabled pairing folder guard accepted")
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE pairing_codes ENABLE TRIGGER jasync_immutable_pairing_folder_support`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE pairing_codes DISABLE TRIGGER jasync_immutable_pairing_cancellation`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("disabled pairing cancellation guard accepted")
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE pairing_codes ENABLE TRIGGER jasync_immutable_pairing_cancellation`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE devices DISABLE TRIGGER jasync_folder_device_guard`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("disabled folder device guard accepted")
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE devices ENABLE TRIGGER jasync_folder_device_guard`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE vaults ALTER COLUMN folder_v4_enabled SET DEFAULT true`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("unsafe folder fence default accepted")
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE vaults ALTER COLUMN folder_v4_enabled SET DEFAULT false`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `UPDATE pairing_codes SET consumed_at=NULL WHERE code_hash=decode(repeat('11',32),'hex')`); err == nil {
		t.Fatal("a consumed invitation was reactivated")
	}
	if _, err = conn.Exec(ctx, `UPDATE pairing_codes SET consumed_at=consumed_at WHERE code_hash=decode(repeat('11',32),'hex')`); err != nil {
		t.Fatalf("idempotent update rejected: %v", err)
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE pairing_codes DISABLE TRIGGER jasync_immutable_pairing_consumption`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("disabled pairing guard accepted")
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE pairing_codes ENABLE TRIGGER jasync_immutable_pairing_consumption`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE devices ALTER COLUMN folder_v4_supported SET DEFAULT true`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("unsafe capability default accepted")
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE devices ALTER COLUMN folder_v4_supported DROP DEFAULT`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err != nil {
		t.Fatal(err)
	}
}

func TestMigrationsPostgres(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	name := make([]byte, 8)
	if _, err = rand.Read(name); err != nil {
		t.Fatal(err)
	}
	schema := "jasync_migration_test_" + hex.EncodeToString(name)
	if _, err = conn.Exec(ctx, "CREATE SCHEMA "+pgx.Identifier{schema}.Sanitize()); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `SELECT set_config('search_path',$1,false)`, schema); err != nil {
		t.Fatal(err)
	}
	other, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close(ctx)
	if _, err = other.Exec(ctx, `SELECT set_config('search_path',$1,false)`, schema); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, db := range []*pgx.Conn{conn, other} {
		wg.Add(1)
		go func(db *pgx.Conn) { defer wg.Done(); results <- Apply(ctx, db) }(db)
	}
	wg.Wait()
	close(results)
	for err := range results {
		if err != nil {
			t.Fatal(err)
		}
	}
	if err = Verify(ctx, conn); err != nil {
		t.Fatalf("current schema rejected: %v", err)
	}
	for _, mode := range []string{"DISABLE", "ENABLE REPLICA"} {
		if _, err = conn.Exec(ctx, "ALTER TABLE revisions "+mode+" TRIGGER jasync_reserve_revision_operation"); err != nil {
			t.Fatal(err)
		}
		if err = Verify(ctx, conn); err == nil {
			t.Fatalf("%s trigger was accepted", mode)
		}
		if _, err = conn.Exec(ctx, `ALTER TABLE revisions ENABLE TRIGGER jasync_reserve_revision_operation`); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = conn.Exec(ctx, `DROP TRIGGER jasync_immutable_operations ON operations`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("missing history trigger was accepted")
	}
	if _, err = conn.Exec(ctx, `CREATE TRIGGER jasync_immutable_operations BEFORE UPDATE OR DELETE ON operations FOR EACH ROW EXECUTE FUNCTION jasync_reject_history_mutation()`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `DROP TRIGGER jasync_reserve_revision_operation ON revisions`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `CREATE TRIGGER jasync_reserve_revision_operation AFTER INSERT ON revisions FOR EACH ROW EXECUTE FUNCTION jasync_reserve_revision_operation()`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("incorrect trigger timing was accepted")
	}
	if _, err = conn.Exec(ctx, `DROP TRIGGER jasync_reserve_revision_operation ON revisions`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `CREATE TRIGGER jasync_reserve_revision_operation BEFORE INSERT ON revisions FOR EACH ROW EXECUTE FUNCTION jasync_reject_history_mutation()`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("incorrect trigger function was accepted")
	}
	if _, err = conn.Exec(ctx, `DROP TRIGGER jasync_reserve_revision_operation ON revisions`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `CREATE TRIGGER jasync_reserve_revision_operation BEFORE INSERT ON revisions FOR EACH ROW EXECUTE FUNCTION jasync_reserve_revision_operation()`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE operation_dispositions DROP CONSTRAINT operation_dispositions_pkey`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("missing disposition primary key was accepted")
	}
	if _, err = conn.Exec(ctx, `ALTER TABLE operation_dispositions ADD PRIMARY KEY (vault_id,operation_id)`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err != nil {
		t.Fatalf("restored protections rejected: %v", err)
	}
	var definition string
	if err = conn.QueryRow(ctx, `SELECT pg_get_functiondef('jasync_reserve_revision_operation()'::regprocedure)`).Scan(&definition); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `CREATE OR REPLACE FUNCTION jasync_reserve_revision_operation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("modified trigger body was accepted")
	}
	if _, err = conn.Exec(ctx, definition); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `ALTER FUNCTION jasync_reserve_revision_operation() SECURITY DEFINER`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("security-definer trigger was accepted")
	}
	if _, err = conn.Exec(ctx, definition); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err != nil {
		t.Fatalf("restored function rejected: %v", err)
	}
	var count int
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM jasync_schema_migrations`).Scan(&count); err != nil || count != len(migrationVersions()) {
		t.Fatalf("ledger count %d: %v", count, err)
	}
	if _, err = conn.Exec(ctx, `UPDATE jasync_schema_migrations SET checksum=decode(repeat('00',32),'hex') WHERE version=1`); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("modified migration checksum verified")
	}
	if err = Apply(ctx, conn); err == nil {
		t.Fatal("modified migration checksum accepted")
	}
	otherSchema := schema + "_unmanaged"
	if _, err = conn.Exec(ctx, "CREATE SCHEMA "+pgx.Identifier{otherSchema}.Sanitize()); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `SELECT set_config('search_path',$1,false)`, otherSchema); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `CREATE TABLE vaults (id integer)`); err != nil {
		t.Fatal(err)
	}
	if err = Apply(ctx, conn); err == nil {
		t.Fatal("unmanaged table was adopted")
	}
	var exists bool
	if err = conn.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relname='jasync_schema_migrations')`).Scan(&exists); err != nil || exists {
		t.Fatalf("ledger left after refusal: %v", err)
	}
	upgradeSchema := schema + "_upgrade"
	if _, err = conn.Exec(ctx, "CREATE SCHEMA "+pgx.Identifier{upgradeSchema}.Sanitize()); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `SELECT set_config('search_path',$1,false)`, upgradeSchema); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, strings.ReplaceAll(initial, "\r\n", "\n")); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `CREATE TABLE jasync_schema_migrations (version integer PRIMARY KEY,checksum bytea NOT NULL CHECK (octet_length(checksum)=32),applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte(strings.ReplaceAll(initial, "\r\n", "\n")))
	if _, err = conn.Exec(ctx, `INSERT INTO jasync_schema_migrations(version,checksum) VALUES(1,$1)`, digest[:]); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err == nil {
		t.Fatal("older schema verified as current")
	}
	if _, err = conn.Exec(ctx, `INSERT INTO vaults(id) VALUES('10000000-0000-4000-8000-000000000001')`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES('20000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001',decode(repeat('00',32),'hex'))`); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,nonce,ciphertext) VALUES('10000000-0000-4000-8000-000000000001',1,'30000000-0000-4000-8000-000000000001',0,'20000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001','put',1,decode(repeat('00',12),'hex'),decode(repeat('00',16),'hex'))`); err != nil {
		t.Fatal(err)
	}
	if err = Apply(ctx, conn); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err != nil {
		t.Fatalf("upgraded schema not verified: %v", err)
	}
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM vaults`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("upgrade lost data: %v", err)
	}
	var stored int64
	if err = conn.QueryRow(ctx, `SELECT stored_ciphertext_bytes FROM vaults WHERE id='10000000-0000-4000-8000-000000000001'`).Scan(&stored); err != nil || stored != 16 {
		t.Fatalf("upgrade ciphertext accounting: %d %v", stored, err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,nonce,ciphertext) VALUES('10000000-0000-4000-8000-000000000001',2,'30000000-0000-4000-8000-000000000001',1,'20000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000002','put',1,decode(repeat('00',12),'hex'),decode(repeat('00',16),'hex'))`); err != nil {
		t.Fatal(err)
	}
	if err = conn.QueryRow(ctx, `SELECT stored_ciphertext_bytes FROM vaults WHERE id='10000000-0000-4000-8000-000000000001'`).Scan(&stored); err != nil || stored != 32 {
		t.Fatalf("post-upgrade ciphertext accounting: %d %v", stored, err)
	}
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM jasync_schema_migrations`).Scan(&count); err != nil || count != len(migrationVersions()) {
		t.Fatalf("upgrade ledger: %v", err)
	}
}

func TestDispositionMigrationRejectsExistingContradiction(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	name := make([]byte, 8)
	if _, err = rand.Read(name); err != nil {
		t.Fatal(err)
	}
	schema := "jasync_contradiction_" + hex.EncodeToString(name)
	if _, err = conn.Exec(ctx, "CREATE SCHEMA "+pgx.Identifier{schema}.Sanitize()); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `SELECT set_config('search_path',$1,false)`, schema); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `CREATE TABLE jasync_schema_migrations(version integer PRIMARY KEY,checksum bytea NOT NULL CHECK(octet_length(checksum)=32),applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
		t.Fatal(err)
	}
	for i, sql := range []string{initial, recovery, ciphertextQuota, cancelledOperations} {
		canonical := strings.ReplaceAll(sql, "\r\n", "\n")
		if _, err = conn.Exec(ctx, canonical); err != nil {
			t.Fatal(err)
		}
		digest := sha256.Sum256([]byte(canonical))
		if _, err = conn.Exec(ctx, `INSERT INTO jasync_schema_migrations(version,checksum) VALUES($1,$2)`, i+1, digest[:]); err != nil {
			t.Fatal(err)
		}
	}
	v, d, op := "10000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000001", "40000000-0000-4000-8000-000000000001"
	if _, err = conn.Exec(ctx, `INSERT INTO vaults(id) VALUES($1)`, v); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES($1,$2,$3)`, d, v, make([]byte, 32)); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,nonce,ciphertext) VALUES($1,1,$2,0,$3,$4,'put',1,$5,$6)`, v, "30000000-0000-4000-8000-000000000001", d, op, make([]byte, 12), make([]byte, 16)); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO cancelled_operations(vault_id,operation_id,device_id) VALUES($1,$2,$3)`, v, op, d); err != nil {
		t.Fatal(err)
	}
	if err = Apply(ctx, conn); err == nil {
		t.Fatal("contradictory history was accepted")
	}
	var count int
	var exists bool
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM jasync_schema_migrations`).Scan(&count); err != nil || count != 4 {
		t.Fatalf("migration ledger changed: %d %v", count, err)
	}
	if err = conn.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_class WHERE oid=to_regclass('operation_dispositions'))`).Scan(&exists); err != nil || exists {
		t.Fatalf("partial migration remained: %v %v", exists, err)
	}
}

func TestImmutableHistoryMigrationRejectsMissingDisposition(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	name := make([]byte, 8)
	if _, err = rand.Read(name); err != nil {
		t.Fatal(err)
	}
	schema := "jasync_missing_disposition_" + hex.EncodeToString(name)
	if _, err = conn.Exec(ctx, "CREATE SCHEMA "+pgx.Identifier{schema}.Sanitize()); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `SELECT set_config('search_path',$1,false)`, schema); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `CREATE TABLE jasync_schema_migrations(version integer PRIMARY KEY,checksum bytea NOT NULL CHECK(octet_length(checksum)=32),applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
		t.Fatal(err)
	}
	for i, sql := range []string{initial, recovery, ciphertextQuota, cancelledOperations, operationDispositions} {
		canonical := strings.ReplaceAll(sql, "\r\n", "\n")
		if _, err = conn.Exec(ctx, canonical); err != nil {
			t.Fatal(err)
		}
		digest := sha256.Sum256([]byte(canonical))
		if _, err = conn.Exec(ctx, `INSERT INTO jasync_schema_migrations(version,checksum) VALUES($1,$2)`, i+1, digest[:]); err != nil {
			t.Fatal(err)
		}
	}
	v, d, op := "10000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000001", "40000000-0000-4000-8000-000000000001"
	if _, err = conn.Exec(ctx, `INSERT INTO vaults(id) VALUES($1)`, v); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES($1,$2,$3)`, d, v, make([]byte, 32)); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,nonce,ciphertext) VALUES($1,1,$2,0,$3,$4,'put',1,$5,$6)`, v, "30000000-0000-4000-8000-000000000001", d, op, make([]byte, 12), make([]byte, 16)); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `DELETE FROM operation_dispositions WHERE vault_id=$1 AND operation_id=$2`, v, op); err != nil {
		t.Fatal(err)
	}
	if err = Apply(ctx, conn); err == nil {
		t.Fatal("missing disposition was accepted")
	}
	var count int
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM jasync_schema_migrations`).Scan(&count); err != nil || count != 5 {
		t.Fatalf("migration ledger changed: %d %v", count, err)
	}
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM revisions WHERE vault_id=$1 AND operation_id=$2`, v, op).Scan(&count); err != nil || count != 1 {
		t.Fatalf("revision lost: %d %v", count, err)
	}
}
