// jasync-admin is an experimental, direct-database operator tool.
// Credentials are written only to newly created files, never to stdout.
package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/internal/config"
	"jasync/server/internal/store"
	"jasync/server/migrations"
)

var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

type deviceRecord struct {
	ID        string     `json:"device_id"`
	RevokedAt *time.Time `json:"revoked_at"`
}

func listDevices(ctx context.Context, db *pgxpool.Pool, vault string) ([]deviceRecord, error) {
	rows, err := db.Query(ctx, `SELECT id::text, revoked_at FROM devices WHERE vault_id=$1 ORDER BY id LIMIT 10001`, vault)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	devices := make([]deviceRecord, 0)
	for rows.Next() {
		var device deviceRecord
		if err := rows.Scan(&device.ID, &device.RevokedAt); err != nil {
			return nil, err
		}
		devices = append(devices, device)
		if len(devices) > 10000 {
			return nil, errors.New("device listing limit exceeded")
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return devices, nil
}

func newUUID() (string, error) {
	id := make([]byte, 16)
	if _, err := rand.Read(id); err != nil {
		return "", err
	}
	id[6] = (id[6] & 0x0f) | 0x40
	id[8] = (id[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:]), nil
}

func writeSecretFile(path string, payload any) error {
	data, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err = f.Write(append(data, '\n')); err != nil {
		return err
	}
	if err = f.Sync(); err != nil {
		return err
	}
	return f.Close()
}

func initialize(ctx context.Context, db store.Store, output string) error {
	if !strings.HasSuffix(output, ".jasync-secret.json") {
		return errors.New("output must end in .jasync-secret.json")
	}
	vault, err := newUUID()
	if err != nil {
		return err
	}
	device, err := newUUID()
	if err != nil {
		return err
	}
	token := make([]byte, 32)
	if _, err = rand.Read(token); err != nil {
		return err
	}
	defer clear(token)
	data := struct {
		Vault  string `json:"vault_id"`
		Device string `json:"device_id"`
		Token  string `json:"token"`
	}{vault, device, base64.RawURLEncoding.EncodeToString(token)}
	// Persist first: if commit outcome is uncertain, the token is not lost.
	if err = writeSecretFile(output, data); err != nil {
		return errors.New("cannot write new credential file")
	}
	if err = db.Bootstrap(ctx, vault, device, token); err != nil {
		return errors.New("database initialization failed; credential file remains for inspection")
	}
	return nil
}

func recoverVault(ctx context.Context, db store.Store, output, vault string, resume bool) error {
	if resume {
		device, token, err := readRecoveryCredential(output, vault)
		if err != nil {
			return errors.New("cannot read pending recovery credential; preserve it for inspection")
		}
		defer clear(token)
		if err = db.RecoverVaultAccess(ctx, vault, device, token); err != nil {
			return errors.New("access recovery failed or is uncertain; credential file remains for inspection")
		}
		return nil
	}
	device, err := newUUID()
	if err != nil {
		return err
	}
	token := make([]byte, 32)
	if _, err = rand.Read(token); err != nil {
		return err
	}
	defer clear(token)
	data := struct {
		Vault  string `json:"vault_id"`
		Device string `json:"device_id"`
		Token  string `json:"token"`
	}{vault, device, base64.RawURLEncoding.EncodeToString(token)}
	if err = writeSecretFile(output, data); err != nil {
		return errors.New("cannot write new recovery credential file")
	}
	if err = db.RecoverVaultAccess(ctx, vault, device, token); err != nil {
		return errors.New("access recovery failed or is uncertain; credential file remains for inspection")
	}
	return nil
}

func readRecoveryCredential(path, vault string) (string, []byte, error) {
	invalid := errors.New("invalid recovery credential")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 1024 {
		return "", nil, invalid
	}
	f, err := os.Open(path)
	if err != nil {
		return "", nil, invalid
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) || !opened.Mode().IsRegular() || opened.Mode().Perm()&0077 != 0 {
		return "", nil, invalid
	}
	data, err := io.ReadAll(io.LimitReader(f, 1025))
	if err != nil || len(data) > 1024 {
		return "", nil, invalid
	}
	defer clear(data)
	dec := json.NewDecoder(strings.NewReader(string(data)))
	first, err := dec.Token()
	if err != nil || first != json.Delim('{') {
		return "", nil, invalid
	}
	values := make(map[string]string, 3)
	for dec.More() {
		keyToken, err := dec.Token()
		key, ok := keyToken.(string)
		if err != nil || !ok || (key != "vault_id" && key != "device_id" && key != "token") {
			return "", nil, invalid
		}
		if _, exists := values[key]; exists {
			return "", nil, invalid
		}
		var value string
		if err := dec.Decode(&value); err != nil {
			return "", nil, invalid
		}
		values[key] = value
	}
	end, err := dec.Token()
	if err != nil || end != json.Delim('}') || len(values) != 3 {
		return "", nil, invalid
	}
	if _, err = dec.Token(); err != io.EOF {
		return "", nil, invalid
	}
	if values["vault_id"] != vault || !uuidPattern.MatchString(values["device_id"]) {
		return "", nil, invalid
	}
	token, err := base64.RawURLEncoding.DecodeString(values["token"])
	if err != nil || len(token) != 32 || base64.RawURLEncoding.EncodeToString(token) != values["token"] {
		clear(token)
		return "", nil, invalid
	}
	return values["device_id"], token, nil
}

func invite(ctx context.Context, db store.Store, output, vault, device string, token []byte) error {
	if !strings.HasSuffix(output, ".jasync-secret.json") || vault == "" || device == "" {
		return errors.New("output must end in .jasync-secret.json; vault and issuer are required")
	}
	// Reserve the output path before creating a code; existing files are never overwritten.
	f, err := os.OpenFile(output, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return errors.New("cannot create invitation file")
	}
	defer f.Close()
	var code []byte
	if token == nil {
		code, err = db.IssuePairing(ctx, vault, device)
	} else {
		code, err = db.IssuePairingWithCredential(ctx, vault, device, token)
	}
	if err != nil {
		return errors.New("cannot issue invitation; empty output file remains")
	}
	defer clear(code)
	data, err := json.Marshal(struct {
		Code string `json:"code"`
	}{base64.RawURLEncoding.EncodeToString(code)})
	if err != nil {
		return err
	}
	if _, err = f.Write(append(data, '\n')); err != nil {
		return errors.New("cannot write invitation; unused code will expire")
	}
	if err = f.Sync(); err != nil {
		return errors.New("cannot persist invitation; unused code will expire")
	}
	return f.Close()
}

func run(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: jasync-admin migrate|grant-api|init|invite|devices|revoke|disable-vault|recover-vault [options]")
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	output := flags.String("out", "", "new credential file")
	vault := flags.String("vault", "", "vault UUID")
	confirmVault := flags.String("confirm-vault", "", "repeat vault UUID for access changes")
	operation := flags.String("operation", "", "stable UUID for the vault disable operation")
	resume := flags.Bool("resume", false, "resume recovery using the existing credential file")
	device := flags.String("issuer", "", "authorized issuer UUID")
	target := flags.String("device", "", "device UUID to revoke")
	credential := flags.String("credential", "", "existing private administrator credential file for guarded operations")
	role := flags.String("role", "", "existing API database login role")
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected argument")
	}
	if args[0] != "init" && args[0] != "invite" && args[0] != "migrate" && args[0] != "devices" && args[0] != "revoke" && args[0] != "grant-api" && args[0] != "disable-vault" && args[0] != "recover-vault" {
		return errors.New("unknown command")
	}
	if args[0] != "grant-api" && *role != "" {
		return errors.New("role is only accepted by grant-api")
	}
	if args[0] != "disable-vault" && args[0] != "recover-vault" && *confirmVault != "" {
		return errors.New("confirm-vault is only accepted for vault access changes")
	}
	if args[0] != "recover-vault" && *resume {
		return errors.New("resume is only accepted for access recovery")
	}
	if args[0] != "disable-vault" && *operation != "" {
		return errors.New("operation is only accepted for disabling vault access")
	}
	if args[0] != "revoke" && args[0] != "invite" && *credential != "" {
		return errors.New("credential is only accepted for invitation or revocation")
	}
	switch args[0] {
	case "grant-api":
		if !apiRolePattern.MatchString(*role) || *output != "" || *vault != "" || *device != "" || *target != "" {
			return errors.New("grant-api requires only an existing API role")
		}
	case "migrate":
		if *output != "" || *vault != "" || *device != "" || *target != "" {
			return errors.New("migrate takes no options")
		}
	case "init":
		if *vault != "" || *device != "" || *target != "" || !strings.HasSuffix(*output, ".jasync-secret.json") {
			return errors.New("init requires only a new secret output file")
		}
	case "invite":
		if !uuidPattern.MatchString(*vault) || !uuidPattern.MatchString(*device) || *target != "" || !strings.HasSuffix(*output, ".jasync-secret.json") {
			return errors.New("invite requires a vault, issuer and new secret output file")
		}
	case "devices":
		if !uuidPattern.MatchString(*vault) || *output != "" || *device != "" || *target != "" {
			return errors.New("devices requires only a vault UUID")
		}
	case "revoke":
		if !uuidPattern.MatchString(*vault) || !uuidPattern.MatchString(*target) || *output != "" || (*credential == "" && *device != "") || (*credential != "" && !uuidPattern.MatchString(*device)) {
			return errors.New("revoke requires a vault and device UUID")
		}
	case "disable-vault", "recover-vault":
		if !uuidPattern.MatchString(*vault) || *confirmVault != *vault || *device != "" || *target != "" || (args[0] == "disable-vault" && (*output != "" || !uuidPattern.MatchString(*operation))) || (args[0] == "recover-vault" && !strings.HasSuffix(*output, ".jasync-secret.json")) {
			return errors.New("vault access change requires matching vault UUIDs; disabling requires an operation UUID and recovery requires a secret output file")
		}
	}
	url, err := config.Secret("JASYNC_DATABASE_URL")
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		return errors.New("invalid database configuration")
	}
	defer pool.Close()
	if err = pool.Ping(ctx); err != nil {
		return errors.New("database unavailable")
	}
	db := store.Store{DB: pool}
	if args[0] == "grant-api" {
		if err := grantAPIPrivileges(ctx, pool, *role); err != nil {
			return fmt.Errorf("API role grant failed: %w", err)
		}
		return nil
	}
	if args[0] == "migrate" {
		if err := migrations.Apply(ctx, pool); err != nil {
			return fmt.Errorf("migration failed: %w", err)
		}
		return nil
	}
	if args[0] == "init" {
		return initialize(ctx, db, *output)
	}
	if args[0] == "disable-vault" {
		if err := db.DisableVaultAccess(ctx, *vault, *operation); err != nil {
			return errors.New("vault access change failed or is uncertain; inspect before retrying")
		}
		return nil
	}
	if args[0] == "recover-vault" {
		return recoverVault(ctx, db, *output, *vault, *resume)
	}
	if args[0] == "devices" {
		devices, err := listDevices(ctx, pool, *vault)
		if err != nil {
			return errors.New("could not list devices")
		}
		return json.NewEncoder(os.Stdout).Encode(devices)
	}
	if args[0] == "revoke" {
		var err error
		if *credential != "" {
			var owner string
			var token []byte
			owner, token, err = readRecoveryCredential(*credential, *vault)
			if err == nil && owner != *device {
				err = errors.New("credential identity mismatch")
			}
			if err == nil {
				err = db.RevokeWithCredential(ctx, *vault, owner, *target, token)
			}
			clear(token)
		} else {
			err = db.Revoke(ctx, *vault, *target)
		}
		if err != nil {
			return errors.New("device not found, already revoked, or database unavailable")
		}
		return nil
	}
	if *credential != "" {
		owner, token, err := readRecoveryCredential(*credential, *vault)
		if err != nil || owner != *device {
			clear(token)
			return errors.New("credential identity mismatch or unavailable")
		}
		defer clear(token)
		return invite(ctx, db, *output, *vault, *device, token)
	}
	return invite(ctx, db, *output, *vault, *device, nil)
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "jasync-admin:", err)
		os.Exit(1)
	}
	if len(os.Args) < 2 || os.Args[1] != "devices" {
		fmt.Println("Completed. This tool is experimental; keep any generated file private.")
	}
}
