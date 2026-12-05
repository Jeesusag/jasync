package main

import (
	"context"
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
	reloaded, err := os.ReadFile(path)
	if err != nil || string(reloaded) != string(raw) {
		t.Fatal("existing file changed")
	}
	invitation := filepath.Join(folder, "invite.jasync-secret.json")
	if err = invite(ctx, db, invitation, first.Vault, first.Device); err != nil {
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
	for _, args := range [][]string{{"devices"}, {"devices", "-vault", "invalid"}, {"revoke", "-vault", "invalid", "-device", "invalid"}, {"migrate", "-device", "unexpected"}} {
		if err := run(args); err == nil {
			t.Fatalf("invalid arguments accepted: %v", args)
		}
	}
}
