package migrations

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestRecoveryIntegrityMigrationPreservesExistingHistory(t *testing.T) {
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
	schema := "jasync_recovery_" + hex.EncodeToString(name)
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
	for i, sql := range migrationVersions()[:16] {
		canonical := strings.ReplaceAll(sql, "\r\n", "\n")
		if _, err = conn.Exec(ctx, canonical); err != nil {
			t.Fatal(err)
		}
		digest := sha256.Sum256([]byte(canonical))
		if _, err = conn.Exec(ctx, `INSERT INTO jasync_schema_migrations(version,checksum) VALUES($1,$2)`, i+1, digest[:]); err != nil {
			t.Fatal(err)
		}
	}
	const vault1 = "1ef00000-0000-4000-8000-000000000001"
	const vault2 = "1ef00000-0000-4000-8000-000000000002"
	const vault3 = "1ef00000-0000-4000-8000-000000000003"
	for _, vault := range []string{vault1, vault2, vault3} {
		if _, err = conn.Exec(ctx, `INSERT INTO vaults(id) VALUES($1)`, vault); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = conn.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES('1ef00001-0000-4000-8000-000000000001',$1,decode(repeat('01',32),'hex'))`, vault1); err != nil {
		t.Fatal(err)
	}
	insertEnvelope := `INSERT INTO vault_recovery_envelopes(vault_id,version,kdf,salt,nonce,ciphertext) VALUES($1,1,'argon2id-v19-m65536-t3-p1',decode(repeat('02',16),'hex'),decode(repeat('03',12),'hex'),decode(repeat('04',48),'hex'))`
	if _, err = conn.Exec(ctx, insertEnvelope, vault2); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES('1ef00001-0000-4000-8000-000000000002',$1,decode(repeat('02',32),'hex'))`, vault2); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,nonce,ciphertext) VALUES($1,1,'1ef00002-0000-4000-8000-000000000002',0,'1ef00001-0000-4000-8000-000000000002','1ef00003-0000-4000-8000-000000000002','put',1,decode(repeat('05',12),'hex'),decode(repeat('06',16),'hex'))`, vault2); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `UPDATE vaults SET cursor=1 WHERE id=$1`, vault2); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `INSERT INTO revisions(vault_id,cursor,file_id,base_cursor,device_id,operation_id,kind,protocol_version,nonce,ciphertext) VALUES($1,1,'1ef00002-0000-4000-8000-000000000001',0,'1ef00001-0000-4000-8000-000000000001','1ef00003-0000-4000-8000-000000000001','put',1,decode(repeat('05',12),'hex'),decode(repeat('06',16),'hex'))`, vault1); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, `UPDATE vaults SET cursor=1 WHERE id=$1`, vault1); err != nil {
		t.Fatal(err)
	}
	if err = Apply(ctx, conn); err != nil {
		t.Fatal(err)
	}
	if err = Verify(ctx, conn); err != nil {
		t.Fatal(err)
	}
	var revisions, envelopes int
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM revisions WHERE vault_id=$1`, vault1).Scan(&revisions); err != nil || revisions != 1 {
		t.Fatalf("historical revision changed: %d %v", revisions, err)
	}
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM vault_recovery_envelopes WHERE vault_id=$1 AND ciphertext=decode(repeat('04',48),'hex')`, vault2).Scan(&envelopes); err != nil || envelopes != 1 {
		t.Fatalf("historical envelope changed: %d %v", envelopes, err)
	}
	if err = conn.QueryRow(ctx, `SELECT count(*) FROM revisions WHERE vault_id=$1`, vault2).Scan(&revisions); err != nil || revisions != 1 {
		t.Fatalf("revision with existing envelope changed: %d %v", revisions, err)
	}
	if _, err = conn.Exec(ctx, insertEnvelope, vault1); err == nil {
		t.Fatal("new envelope accepted after historical revision")
	}
	if _, err = conn.Exec(ctx, `UPDATE vaults SET cursor=0 WHERE id=$1`, vault1); err != nil {
		t.Fatal(err)
	}
	if _, err = conn.Exec(ctx, insertEnvelope, vault1); err == nil {
		t.Fatal("new envelope accepted after cursor rollback")
	}
	if _, err = conn.Exec(ctx, `UPDATE vault_recovery_envelopes SET ciphertext=ciphertext WHERE vault_id=$1`, vault2); err == nil {
		t.Fatal("existing envelope was mutable")
	}
	if _, err = conn.Exec(ctx, insertEnvelope, vault3); err != nil {
		t.Fatalf("empty vault recovery rejected: %v", err)
	}
}
