package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"jasync/server/internal/store"
	"jasync/server/migrations"
)

func TestBootstrapAndInvitation(t *testing.T) {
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
	if err = migrations.Apply(ctx, conn); err != nil {
		t.Fatal(err)
	}
	db := store.Store{DB: conn}
	folder := t.TempDir()
	path := filepath.Join(folder, "device.jasync-secret.json")
	if err = initialize(ctx, db, path); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var first struct {
		Vault  string `json:"vault_id"`
		Device string `json:"device_id"`
		Token  string `json:"token"`
	}
	if err = json.Unmarshal(raw, &first); err != nil {
		t.Fatal(err)
	}
	secret, err := base64.RawURLEncoding.DecodeString(first.Token)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := db.Authenticate(ctx, first.Vault, secret); err != nil || got != first.Device {
		t.Fatalf("bootstrap authentication: %v", err)
	}
	if err = initialize(ctx, db, path); err == nil {
		t.Fatal("existing credentials overwritten")
	}
	t.Setenv("JASYNC_DATABASE_URL", url)
	guardedInvite := filepath.Join(folder, "guarded-invite.jasync-secret.json")
	if err = run([]string{"invite", "-out", guardedInvite, "-vault", first.Vault, "-issuer", "20000000-0000-4000-8000-000000000099", "-credential", path}); err == nil {
		t.Fatal("mismatched issuer accepted")
	}
	if _, err = os.Stat(guardedInvite); !os.IsNotExist(err) {
		t.Fatal("rejected issuer created invitation file")
	}
	if err = run([]string{"invite", "-out", guardedInvite, "-vault", first.Vault, "-issuer", first.Device, "-credential", path}); err != nil {
		t.Fatal(err)
	}
	reloaded, err := os.ReadFile(path)
	if err != nil || string(reloaded) != string(raw) {
		t.Fatal("existing file changed")
	}
	invitation := filepath.Join(folder, "invite.jasync-secret.json")
	if err = invite(ctx, db, invitation, first.Vault, first.Device, nil); err != nil {
		t.Fatal(err)
	}
	inviteBytes, err := os.ReadFile(invitation)
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Code string `json:"code"`
	}
	if err = json.Unmarshal(inviteBytes, &doc); err != nil {
		t.Fatal(err)
	}
	code, err := base64.RawURLEncoding.DecodeString(doc.Code)
	if err != nil {
		t.Fatal(err)
	}
	result, err := db.RedeemPairing(ctx, code)
	if err != nil || result.VaultID != first.Vault {
		t.Fatalf("redeem: %v", err)
	}
	if _, err = db.RedeemPairing(ctx, code); err == nil {
		t.Fatal("invitation replay accepted")
	}
}

func TestInitializeTwoIndependentVaults(t *testing.T) {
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
	if err = migrations.Apply(ctx, conn); err != nil {
		t.Fatal(err)
	}
	db := store.Store{DB: conn}
	var records [2]struct {
		Vault  string `json:"vault_id"`
		Device string `json:"device_id"`
		Token  string `json:"token"`
	}
	var secrets [2][]byte
	for i, name := range []string{"first.jasync-secret.json", "second.jasync-secret.json"} {
		path := filepath.Join(t.TempDir(), name)
		if err = initialize(ctx, db, path); err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if err = json.Unmarshal(raw, &records[i]); err != nil {
			t.Fatal(err)
		}
		secrets[i], err = base64.RawURLEncoding.DecodeString(records[i].Token)
		if err != nil {
			t.Fatal(err)
		}
	}
	if records[0].Vault == records[1].Vault || records[0].Device == records[1].Device {
		t.Fatal("new vault or device reused existing identity")
	}
	for i := range records {
		if got, err := db.Authenticate(ctx, records[i].Vault, secrets[i]); err != nil || got != records[i].Device {
			t.Fatalf("own credential: %v", err)
		}
		if _, err := db.Authenticate(ctx, records[i].Vault, secrets[1-i]); err == nil {
			t.Fatal("cross-vault credential accepted")
		}
		code, err := db.IssuePairing(ctx, records[i].Vault, records[i].Device)
		if err != nil {
			t.Fatal(err)
		}
		result, err := db.RedeemPairing(ctx, code)
		clear(code)
		if err != nil || result.VaultID != records[i].Vault {
			t.Fatalf("independent invitation: %v", err)
		}
	}
	t.Setenv("JASYNC_DATABASE_URL", url)
	disableID, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	if err = run([]string{"disable-vault", "-vault", records[0].Vault, "-confirm-vault", records[1].Vault, "-operation", disableID}); err == nil {
		t.Fatal("mismatched confirmation accepted")
	}
	if _, err = db.Authenticate(ctx, records[0].Vault, secrets[0]); err != nil {
		t.Fatal("invalid confirmation changed access")
	}
	if err = run([]string{"disable-vault", "-vault", records[0].Vault, "-confirm-vault", records[0].Vault, "-operation", disableID}); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Authenticate(ctx, records[0].Vault, secrets[0]); err == nil {
		t.Fatal("old credential still active")
	}
	if _, err = db.Authenticate(ctx, records[1].Vault, secrets[1]); err != nil {
		t.Fatal("other vault affected")
	}
	output := filepath.Join(t.TempDir(), "recovered.jasync-secret.json")
	if err = run([]string{"recover-vault", "-vault", records[0].Vault, "-confirm-vault", records[0].Vault, "-out", output}); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err = run([]string{"recover-vault", "-vault", records[0].Vault, "-confirm-vault", records[0].Vault, "-out", output, "-resume"}); err != nil {
			t.Fatalf("confirm pending recovery: %v", err)
		}
	}
	raw, err := os.ReadFile(output)
	if err != nil {
		t.Fatal(err)
	}
	var recovered struct {
		Vault  string `json:"vault_id"`
		Device string `json:"device_id"`
		Token  string `json:"token"`
	}
	if err = json.Unmarshal(raw, &recovered); err != nil {
		t.Fatal(err)
	}
	secret, err := base64.RawURLEncoding.DecodeString(recovered.Token)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := db.Authenticate(ctx, recovered.Vault, secret); err != nil || got != recovered.Device || recovered.Vault != records[0].Vault {
		t.Fatalf("recovered credential: %v", err)
	}
	if err = run([]string{"disable-vault", "-vault", records[0].Vault, "-confirm-vault", records[0].Vault, "-operation", disableID}); err != nil {
		t.Fatalf("disable replay: %v", err)
	}
	if _, err = db.Authenticate(ctx, recovered.Vault, secret); err != nil {
		t.Fatal("replay revoked recovered credential")
	}
	if err = run([]string{"recover-vault", "-vault", records[0].Vault, "-confirm-vault", records[0].Vault, "-out", output}); err == nil {
		t.Fatal("existing recovery credential overwritten")
	}
	if after, err := os.ReadFile(output); err != nil || string(after) != string(raw) {
		t.Fatal("recovery credential changed")
	}
	secondDisableID, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	if err = run([]string{"disable-vault", "-vault", records[0].Vault, "-confirm-vault", records[0].Vault, "-operation", secondDisableID}); err != nil {
		t.Fatal(err)
	}
	if err = run([]string{"recover-vault", "-vault", records[0].Vault, "-confirm-vault", records[0].Vault, "-out", output, "-resume"}); err == nil {
		t.Fatal("revoked recovery credential reactivated")
	}
	pending := filepath.Join(t.TempDir(), "pending.jasync-secret.json")
	pendingDevice := "fd000000-0000-4000-8000-000000000001"
	pendingToken := make([]byte, 32)
	if _, err = rand.Read(pendingToken); err != nil {
		t.Fatal(err)
	}
	if err = writeSecretFile(pending, map[string]string{"vault_id": records[0].Vault, "device_id": pendingDevice, "token": base64.RawURLEncoding.EncodeToString(pendingToken)}); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err = run([]string{"recover-vault", "-vault", records[0].Vault, "-confirm-vault", records[0].Vault, "-out", pending, "-resume"}); err != nil {
			t.Fatalf("resume before or after commit (%d): %v", i, err)
		}
	}
	if got, err := db.Authenticate(ctx, records[0].Vault, pendingToken); err != nil || got != pendingDevice {
		t.Fatalf("pending credential unavailable: %v", err)
	}
}

func TestReadPendingRecoveryCredential(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "pending.jasync-secret.json")
	vault := "10000000-0000-4000-8000-000000000001"
	device := "20000000-0000-4000-8000-000000000001"
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	valid := `{"vault_id":"` + vault + `","device_id":"` + device + `","token":"` + token + `"}`
	for _, tc := range []struct {
		name, data string
		valid      bool
	}{
		{"valid", valid, true}, {"duplicate", strings.Replace(valid, `"vault_id":`, `"vault_id":"`+vault+`","vault_id":`, 1), false},
		{"extra", strings.TrimSuffix(valid, "}") + `,"other":"x"}`, false}, {"trailing", valid + ` {}`, false},
		{"vault mismatch", valid, false}, {"noncanonical", strings.Replace(valid, token, token[:42]+"B", 1), false}, {"oversize", strings.Repeat(" ", 1025), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(path, []byte(tc.data), 0600); err != nil {
				t.Fatal(err)
			}
			target := vault
			if tc.name == "vault mismatch" {
				target = "10000000-0000-4000-8000-000000000002"
			}
			got, secret, err := readRecoveryCredential(path, target)
			if (err == nil) != tc.valid {
				t.Fatalf("valid=%v error=%v", tc.valid, err)
			}
			if tc.valid && (got != device || len(secret) != 32) {
				t.Fatal("wrong credential")
			}
			clear(secret)
		})
	}
	if err := os.WriteFile(path, []byte(valid), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if _, _, err := readRecoveryCredential(path, vault); err == nil {
		t.Fatal("insecure mode accepted")
	}
	link := filepath.Join(dir, "link.jasync-secret.json")
	if err := os.Symlink(path, link); err == nil {
		if _, _, err := readRecoveryCredential(link, vault); err == nil {
			t.Fatal("symlink accepted")
		}
	}
}

func TestMigrateCommand(t *testing.T) {
	databaseURL := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	id, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	schema := "jasync_cli_" + strings.ReplaceAll(id, "-", "")
	if _, err = conn.Exec(ctx, "CREATE SCHEMA "+pgx.Identifier{schema}.Sanitize()); err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	query := u.Query()
	query.Set("search_path", schema)
	u.RawQuery = query.Encode()
	t.Setenv("JASYNC_DATABASE_URL", u.String())
	if err = run([]string{"migrate"}); err != nil {
		t.Fatal(err)
	}
	if err = run([]string{"migrate"}); err != nil {
		t.Fatal(err)
	}
	output := filepath.Join(t.TempDir(), "device.jasync-secret.json")
	if err = run([]string{"init", "-out", output}); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(output); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(output)
	if err != nil {
		t.Fatal(err)
	}
	var credential struct {
		Vault  string `json:"vault_id"`
		Device string `json:"device_id"`
		Token  string `json:"token"`
	}
	if err := json.Unmarshal(raw, &credential); err != nil {
		t.Fatal(err)
	}
	token, err := base64.RawURLEncoding.DecodeString(credential.Token)
	if err != nil {
		t.Fatal(err)
	}
	scoped, err := pgx.Connect(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	defer scoped.Close(ctx)
	db := store.Store{DB: scoped}
	if _, err := db.Authenticate(ctx, credential.Vault, token); err != nil {
		t.Fatal(err)
	}
	if err := run([]string{"devices", "-vault", credential.Vault}); err != nil {
		t.Fatal(err)
	}
	code, err := db.IssuePairing(ctx, credential.Vault, credential.Device)
	if err != nil {
		t.Fatal(err)
	}
	paired, err := db.RedeemPairing(ctx, code)
	clear(code)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(paired.Token)
	if err = run([]string{"revoke", "-vault", credential.Vault, "-device", credential.Device, "-issuer", credential.Device, "-credential", output}); err == nil {
		t.Fatal("guarded self-revocation accepted")
	}
	if err = run([]string{"revoke", "-vault", credential.Vault, "-device", paired.DeviceID, "-issuer", paired.DeviceID, "-credential", output}); err == nil {
		t.Fatal("mismatched credential accepted")
	}
	if err = run([]string{"revoke", "-vault", credential.Vault, "-device", paired.DeviceID, "-issuer", credential.Device, "-credential", output}); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Authenticate(ctx, credential.Vault, paired.Token); err == nil {
		t.Fatal("guarded target still active")
	}
	if _, err = db.Authenticate(ctx, credential.Vault, token); err != nil {
		t.Fatal("guarded owner revoked")
	}
	if err := run([]string{"revoke", "-vault", credential.Vault, "-device", credential.Device}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Authenticate(ctx, credential.Vault, token); err == nil {
		t.Fatal("revoked credential accepted")
	}
	if err := run([]string{"revoke", "-vault", credential.Vault, "-device", credential.Device}); err == nil {
		t.Fatal("repeated revocation unexpectedly succeeded")
	}
}

func TestAdminRejectsInvalidDeviceArguments(t *testing.T) {
	for _, args := range [][]string{{"devices"}, {"devices", "-vault", "invalid"}, {"revoke", "-vault", "invalid", "-device", "invalid"}, {"migrate", "-device", "unexpected"}, {"disable-vault", "-vault", "10000000-0000-4000-8000-000000000001", "-confirm-vault", "10000000-0000-4000-8000-000000000001"}, {"recover-vault", "-vault", "10000000-0000-4000-8000-000000000001", "-confirm-vault", "10000000-0000-4000-8000-000000000001", "-operation", "20000000-0000-4000-8000-000000000001", "-out", "test.jasync-secret.json"}} {
		if err := run(args); err == nil {
			t.Fatalf("invalid arguments accepted: %v", args)
		}
	}
}
