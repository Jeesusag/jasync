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
	var count int
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM jasync_schema_migrations`).Scan(&count); err != nil || count != 4 {
		t.Fatalf("ledger count %d: %v", count, err)
	}
	if _, err = conn.Exec(ctx, `UPDATE jasync_schema_migrations SET checksum=decode(repeat('00',32),'hex') WHERE version=1`); err != nil {
		t.Fatal(err)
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
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM jasync_schema_migrations`).Scan(&count); err != nil || count != 4 {
		t.Fatalf("upgrade ledger: %v", err)
	}
}
