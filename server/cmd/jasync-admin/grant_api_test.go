package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	neturl "net/url"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/internal/api"
	"jasync/server/internal/dbrole"
	"jasync/server/internal/store"
	"jasync/server/migrations"
)

func TestGrantAPIUsesRestrictedRole(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated disposable PostgreSQL")
	}
	ctx := context.Background()
	admin, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	if err = migrations.Apply(ctx, admin); err != nil {
		t.Fatal(err)
	}
	id, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	role := "jasync_test_" + strings.ReplaceAll(id, "-", "")[:12]
	password := "synthetic" + strings.ReplaceAll(id, "-", "")
	quoted := pgx.Identifier{role}.Sanitize()
	if _, err = admin.Exec(ctx, "CREATE ROLE "+quoted+" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '"+password+"'"); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := admin.Exec(context.Background(), "DROP OWNED BY "+quoted); err != nil {
			t.Errorf("remove synthetic grants: %v", err)
		}
		if _, err := admin.Exec(context.Background(), "DROP ROLE "+quoted); err != nil {
			t.Errorf("remove synthetic role: %v", err)
		}
	}()
	t.Setenv("JASYNC_DATABASE_URL", url)
	t.Setenv("JASYNC_DATABASE_URL_FILE", "")
	if err = run([]string{"grant-api", "-role", role}); err != nil {
		t.Fatal(err)
	}
	if err = grantAPIPrivileges(ctx, admin, role); err != nil {
		t.Fatalf("repeat grant: %v", err)
	}
	var current string
	if err = admin.QueryRow(ctx, `SELECT current_user`).Scan(&current); err != nil {
		t.Fatal(err)
	}
	if err = grantAPIPrivileges(ctx, admin, current); err == nil {
		t.Fatal("administrative role accepted")
	}
	if err = dbrole.VerifyCurrent(ctx, admin, role); err == nil {
		t.Fatal("administrative connection accepted")
	}
	vault, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	device, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	file, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	operation, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	token := make([]byte, 32)
	token[0] = 77
	owner := store.Store{DB: admin}
	if err = owner.Bootstrap(ctx, vault, device, token); err != nil {
		t.Fatal(err)
	}
	code, err := owner.IssuePairing(ctx, vault, device)
	if err != nil {
		t.Fatal(err)
	}
	switched, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = switched.Exec(ctx, "SET ROLE "+quoted); err != nil {
		t.Fatal(err)
	}
	if err = dbrole.VerifyCurrent(ctx, switched, role); err == nil {
		t.Fatal("switched role accepted")
	}
	if err = switched.Close(ctx); err != nil {
		t.Fatal(err)
	}
	u, err := neturl.Parse(url)
	if err != nil {
		t.Fatal(err)
	}
	u.User = neturl.UserPassword(role, password)
	conn, err := pgx.Connect(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if err = dbrole.VerifyCurrent(ctx, conn, role); err != nil {
		t.Fatalf("restricted login rejected: %v", err)
	}
	if err = dbrole.VerifyCurrent(ctx, conn, "different_role"); err == nil {
		t.Fatal("wrong configured role accepted")
	}
	if _, err = admin.Exec(ctx, "REVOKE UPDATE (cancellation_hash) ON pairing_codes FROM "+quoted); err != nil {
		t.Fatal(err)
	}
	if err = dbrole.VerifyCurrent(ctx, conn, role); err == nil {
		t.Fatal("missing pairing cancellation privilege accepted")
	}
	if err = grantAPIPrivileges(ctx, admin, role); err != nil {
		t.Fatalf("restore cancellation grant: %v", err)
	}
	if _, err = admin.Exec(ctx, "REVOKE UPDATE (redeemed_folder_v4) ON pairing_codes FROM "+quoted); err != nil {
		t.Fatal(err)
	}
	if err = dbrole.VerifyCurrent(ctx, conn, role); err == nil {
		t.Fatal("missing pairing capability privilege accepted")
	}
	if err = grantAPIPrivileges(ctx, admin, role); err != nil {
		t.Fatalf("restore pairing capability grant: %v", err)
	}
	if _, err = admin.Exec(ctx, "REVOKE UPDATE (folder_v4_supported) ON devices FROM "+quoted); err != nil {
		t.Fatal(err)
	}
	if err = dbrole.VerifyCurrent(ctx, conn, role); err == nil {
		t.Fatal("missing capability update privilege accepted")
	}
	if err = grantAPIPrivileges(ctx, admin, role); err != nil {
		t.Fatalf("restore capability grant: %v", err)
	}
	if err = dbrole.VerifyCurrent(ctx, conn, role); err != nil {
		t.Fatalf("restored capability grant rejected: %v", err)
	}
	if _, err = admin.Exec(ctx, "REVOKE UPDATE (cursor) ON vaults FROM "+quoted); err != nil {
		t.Fatal(err)
	}
	if err = dbrole.VerifyCurrent(ctx, conn, role); err == nil {
		t.Fatal("incomplete role accepted")
	}
	if err = grantAPIPrivileges(ctx, admin, role); err != nil {
		t.Fatal(err)
	}
	if _, err = admin.Exec(ctx, "GRANT UPDATE (id) ON vaults TO "+quoted); err != nil {
		t.Fatal(err)
	}
	if err = dbrole.VerifyCurrent(ctx, conn, role); err == nil {
		t.Fatal("excessive update privilege accepted")
	}
	if _, err = admin.Exec(ctx, "REVOKE UPDATE (id) ON vaults FROM "+quoted); err != nil {
		t.Fatal(err)
	}
	if err = migrations.Verify(ctx, conn); err != nil {
		t.Fatalf("restricted schema verification: %v", err)
	}
	runtime := store.Store{DB: conn}
	if got, err := runtime.Authenticate(ctx, vault, token); err != nil || got != device {
		t.Fatalf("authentication: %v", err)
	}
	capHandler := (api.API{Backend: runtime}).Handler()
	capRequest := httptest.NewRequest(http.MethodPut, "/v1/vaults/"+vault+"/device-capabilities", strings.NewReader(`{"folder_v4":false}`))
	capRequest.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
	capResponse := httptest.NewRecorder()
	capHandler.ServeHTTP(capResponse, capRequest)
	if capResponse.Code != http.StatusNoContent {
		t.Fatalf("restricted capability declaration: %d", capResponse.Code)
	}
	capRequest = httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/device-capabilities", nil)
	capRequest.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
	capResponse = httptest.NewRecorder()
	capHandler.ServeHTTP(capResponse, capRequest)
	if capResponse.Code != http.StatusOK || !strings.Contains(capResponse.Body.String(), `"folder_v4":false`) {
		t.Fatalf("restricted capability inventory: %d", capResponse.Code)
	}
	capRequest = httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/device-capabilities/self", nil)
	capRequest.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
	capResponse = httptest.NewRecorder()
	capHandler.ServeHTTP(capResponse, capRequest)
	if capResponse.Code != http.StatusOK || strings.TrimSpace(capResponse.Body.String()) != `{"folder_v4":false}` {
		t.Fatalf("restricted capability readback: %d", capResponse.Code)
	}
	capRequest = httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/folder-mode", nil)
	capRequest.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
	capResponse = httptest.NewRecorder()
	capHandler.ServeHTTP(capResponse, capRequest)
	if capResponse.Code != http.StatusOK || strings.TrimSpace(capResponse.Body.String()) != `{"folder_v4_enabled":false}` {
		t.Fatalf("restricted folder mode: %d", capResponse.Code)
	}
	envelope := store.RecoveryEnvelope{Version: 1, KDF: store.RecoveryKDF, Salt: make([]byte, 16), Nonce: make([]byte, 12), Ciphertext: make([]byte, 48)}
	if err = runtime.SetRecovery(ctx, vault, device, envelope); err != nil {
		t.Fatalf("recovery: %v", err)
	}
	op := store.Operation{VaultID: vault, DeviceID: device, ID: operation, FileID: file, Kind: "put", ProtocolVersion: 1, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
	if _, err = runtime.Apply(ctx, op); err != nil {
		t.Fatalf("revision: %v", err)
	}
	if _, err = runtime.Changes(ctx, vault, device, 0, 1); err != nil {
		t.Fatalf("changes: %v", err)
	}
	if _, _, err = runtime.SnapshotPage(ctx, vault, device, nil, nil); err != nil {
		t.Fatalf("snapshot: %v", err)
	}
	cancelID, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	if err = runtime.CancelOperation(ctx, vault, device, cancelID); err != nil {
		t.Fatalf("cancellation: %v", err)
	}
	if err = runtime.VerifyCancellation(ctx, vault, device, cancelID); err != nil {
		t.Fatalf("cancellation readback: %v", err)
	}
	if err = runtime.SetRecovery(ctx, vault, device, envelope); err != nil {
		t.Fatalf("recovery retry after revision: %v", err)
	}
	if _, err = runtime.GetRecovery(ctx, vault, device); err != nil {
		t.Fatalf("get recovery: %v", err)
	}
	if _, err = runtime.RedeemPairing(ctx, code); err != nil {
		t.Fatalf("pairing: %v", err)
	}
	retryCode, err := owner.IssuePairing(ctx, vault, device)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(retryCode)
	retryDevice, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	retryToken := make([]byte, 32)
	retryToken[0] = 78
	for i := 0; i < 2; i++ {
		if _, err = runtime.RedeemPairingRetryable(ctx, retryCode, retryDevice, retryToken); err != nil {
			t.Fatalf("restricted retryable pairing %d: %v", i, err)
		}
	}
	retryHash := sha256.Sum256(retryCode)
	if _, err = conn.Exec(ctx, `UPDATE pairing_codes SET redeemed_device_id=NULL WHERE code_hash=$1`, retryHash[:]); err == nil {
		t.Fatal("restricted role changed a consumed pairing binding")
	} else {
		var rejected *pgconn.PgError
		if !errors.As(err, &rejected) || rejected.Code != "55000" {
			t.Fatalf("unexpected binding guard error: %v", err)
		}
	}
	cancelCode, err := owner.IssuePairing(ctx, vault, device)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(cancelCode)
	cancelDevice, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err = runtime.CancelPairingRetryable(ctx, cancelCode, cancelDevice, retryToken); err != nil {
			t.Fatalf("restricted pairing cancellation %d: %v", i, err)
		}
	}
	if _, err = runtime.RedeemPairingRetryable(ctx, cancelCode, cancelDevice, retryToken); !errors.Is(err, store.ErrUnauthorized) {
		t.Fatalf("cancelled pairing redeemed: %v", err)
	}
	folderCode, err := owner.IssuePairing(ctx, vault, device)
	if err != nil {
		t.Fatal(err)
	}
	defer clear(folderCode)
	folderDevice, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	folderToken := make([]byte, 32)
	folderToken[0] = 79
	for i := 0; i < 2; i++ {
		if _, err = runtime.RedeemPairingWithFolderSupport(ctx, folderCode, folderDevice, folderToken); err != nil {
			t.Fatalf("restricted folder pairing %d: %v", i, err)
		}
	}
	// A separate synthetic vault exercises the future v4 transactions with the
	// same restricted role, without activating the existing test vault.
	modeVault, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	modeDevice, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	modeFile, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	modeOperation, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	modeCancel, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	modeToken := make([]byte, 32)
	modeToken[0] = 80
	if err = owner.Bootstrap(ctx, modeVault, modeDevice, modeToken); err != nil {
		t.Fatal(err)
	}
	if err = runtime.SetFolderCapability(ctx, modeVault, modeDevice, true); err != nil {
		t.Fatal(err)
	}
	if _, err = admin.Exec(ctx, `UPDATE vaults SET folder_v4_enabled=true WHERE id=$1`, modeVault); err != nil {
		t.Fatal(err)
	}
	modeOp := store.Operation{VaultID: modeVault, DeviceID: modeDevice, ID: modeOperation, FileID: modeFile, Kind: "put", ProtocolVersion: 2, PayloadFormat: 4, CheckVaultCursor: true, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
	if _, err = runtime.ApplyFolderV4(ctx, modeOp); err != nil {
		t.Fatalf("restricted v4 write: %v", err)
	}
	if _, err = runtime.ChangesFolderV4(ctx, modeVault, modeDevice, 0, 1); err != nil {
		t.Fatalf("restricted v4 changes: %v", err)
	}
	if _, _, err = runtime.SnapshotPageFolderV4(ctx, modeVault, modeDevice, nil, nil); err != nil {
		t.Fatalf("restricted v4 snapshot: %v", err)
	}
	if _, err = runtime.RevisionFolderV4(ctx, modeVault, modeDevice, 1); err != nil {
		t.Fatalf("restricted v4 revision: %v", err)
	}
	if _, err = runtime.HistoryFolderV4(ctx, modeVault, modeDevice, modeFile, 0); err != nil {
		t.Fatalf("restricted v4 history: %v", err)
	}
	if err = runtime.CancelOperationFolderV4(ctx, modeVault, modeDevice, modeCancel); err != nil {
		t.Fatalf("restricted v4 cancel: %v", err)
	}
	if err = runtime.VerifyCancellationFolderV4(ctx, modeVault, modeDevice, modeCancel); err != nil {
		t.Fatalf("restricted v4 cancel readback: %v", err)
	}
	codeHash := sha256.Sum256(code)
	if _, err = conn.Exec(ctx, `UPDATE pairing_codes SET consumed_at=NULL WHERE code_hash=$1`, codeHash[:]); err == nil {
		t.Fatal("restricted role reactivated a consumed invitation")
	} else {
		var rejected *pgconn.PgError
		if !errors.As(err, &rejected) || rejected.Code != "55000" {
			t.Fatalf("unexpected pairing guard error: %v", err)
		}
	}
	httpFile, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	httpOperation, err := newUUID()
	if err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(map[string]any{"operation_id": httpOperation, "file_id": httpFile, "base_revision": "0", "kind": "put", "protocol_version": 1, "nonce": make([]byte, 12), "ciphertext": make([]byte, 16)})
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/v1/vaults/"+vault+"/operations", bytes.NewReader(payload))
	request.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
	response := httptest.NewRecorder()
	(api.API{Backend: runtime}).Handler().ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("restricted HTTP write: %d", response.Code)
	}
	for _, statement := range []string{`DELETE FROM revisions`, `UPDATE revisions SET ciphertext=ciphertext`, `UPDATE vaults SET folder_v4_enabled=true`, `TRUNCATE operation_dispositions`, `SELECT * FROM vault_access_disables`, `INSERT INTO vault_access_disables(operation_id,vault_id) SELECT id,id FROM vaults LIMIT 0`, `ALTER TABLE revisions DISABLE TRIGGER jasync_reserve_revision_operation`, `ALTER TABLE devices DISABLE TRIGGER jasync_folder_device_guard`, `CREATE OR REPLACE FUNCTION jasync_reserve_revision_operation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`} {
		tx, err := conn.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		_, failure := tx.Exec(ctx, statement)
		tx.Rollback(ctx)
		var denied *pgconn.PgError
		if !errors.As(failure, &denied) || denied.Code != "42501" {
			t.Fatalf("role unexpectedly allowed privileged statement %q: %v", statement, failure)
		}
	}
	if _, err = admin.Exec(ctx, "GRANT SELECT ON vault_access_disables TO "+quoted); err != nil {
		t.Fatal(err)
	}
	if err = grantAPIPrivileges(ctx, admin, role); err == nil {
		t.Fatal("role with administrative receipt access accepted")
	}
	if _, err = admin.Exec(ctx, "REVOKE SELECT ON vault_access_disables FROM "+quoted); err != nil {
		t.Fatal(err)
	}
	if _, err = admin.Exec(ctx, "GRANT UPDATE (id) ON vaults TO "+quoted); err != nil {
		t.Fatal(err)
	}
	if err = grantAPIPrivileges(ctx, admin, role); err == nil {
		t.Fatal("role with unexpected vault update accepted")
	}
	if _, err = admin.Exec(ctx, "REVOKE UPDATE (id) ON vaults FROM "+quoted); err != nil {
		t.Fatal(err)
	}
	if _, err = admin.Exec(ctx, "GRANT SELECT ON revisions TO "+quoted+" WITH GRANT OPTION"); err != nil {
		t.Fatal(err)
	}
	if err = grantAPIPrivileges(ctx, admin, role); err == nil {
		t.Fatal("role with grant option accepted")
	}
	if _, err = admin.Exec(ctx, "REVOKE GRANT OPTION FOR SELECT ON revisions FROM "+quoted); err != nil {
		t.Fatal(err)
	}
	if _, err = admin.Exec(ctx, "GRANT UPDATE ON revisions TO "+quoted); err != nil {
		t.Fatal(err)
	}
	if err = grantAPIPrivileges(ctx, admin, role); err == nil {
		t.Fatal("role with history update privilege accepted")
	}
}

func TestGrantAPIRejectsInvalidArguments(t *testing.T) {
	for _, args := range [][]string{{"grant-api"}, {"grant-api", "-role", "Bad-Name"}, {"grant-api", "-role", "safe", "-vault", "unexpected"}, {"migrate", "-role", "safe"}} {
		if err := run(args); err == nil {
			t.Fatalf("invalid arguments accepted: %v", args)
		}
	}
}
