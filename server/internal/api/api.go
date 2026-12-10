// Package api implements an experimental HTTP contract. It is not enabled by
// the prototype server and must not be exposed until pairing and TLS exist.
package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"jasync/server/internal/store"
)

type Backend interface {
	Authenticate(context.Context, string, []byte) (string, error)
	Apply(context.Context, store.Operation) (int64, error)
	Changes(context.Context, string, string, int64, int) ([]store.Revision, error)
}

type API struct {
	Backend            Backend
	Context            context.Context
	AllowedOrigin      string
	events             *eventHub
	authFailures       *pairingLimiter
	authGate           chan struct{}
	folderProtocol     bool
	cursorPrecondition bool
}

var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

const maxRequest = 36 * 1024 * 1024

func (a API) Handler() http.Handler {
	_, a.cursorPrecondition = a.Backend.(interface{ SupportsLegacyVaultCursorPrecondition() })
	mux := http.NewServeMux()
	bulk := newConcurrencyLimiter(4)
	cancellations := newConcurrencyLimiter(4)
	recovery := newConcurrencyLimiter(8)
	deviceCapabilities := newConcurrencyLimiter(8)
	a.events = newEventHub(a.Context, a.AllowedOrigin)
	a.authFailures = newPairingLimiter()
	a.authFailures.limit = 60
	a.authGate = make(chan struct{}, 16)
	tickets := newPairingLimiter()
	tickets.limit = 30
	streams := newPairingLimiter()
	streams.limit = 60
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	pairing := newPairingLimiter()
	mux.HandleFunc("POST /v1/pair/redeem", pairing.wrap(a.redeem))
	mux.HandleFunc("POST /v1/pair/redeem-retryable", pairing.wrap(a.redeemRetryable))
	mux.HandleFunc("POST /v1/vaults/{vault}/pair/redeem-retryable", pairing.wrap(a.redeemForVault))
	mux.HandleFunc("POST /v1/vaults/{vault}/pair/cancel-retryable", pairing.wrap(a.cancelPairingForVault))
	mux.HandleFunc("POST /v1/pair/redeem-folder-v4", pairing.wrap(a.redeemFolderV4))
	mux.HandleFunc("POST /v1/pair/cancel-retryable", pairing.wrap(a.cancelPairingRetryable))
	mux.HandleFunc("POST /v1/vaults/{vault}/ws-ticket", tickets.wrap(a.issueEventTicket))
	mux.HandleFunc("GET /v1/vaults/{vault}/events", streams.wrap(a.eventStream))
	mux.HandleFunc("POST /v1/vaults/{vault}/operations", bulk.wrap(a.write))
	mux.HandleFunc("POST /v1/vaults/{vault}/operations/{operation}/cancel", cancellations.wrap(a.cancelOperation))
	mux.HandleFunc("GET /v1/vaults/{vault}/operations/{operation}/cancel", cancellations.wrap(a.verifyCancellation))
	mux.HandleFunc("GET /v1/vaults/{vault}/capabilities", a.capabilities)
	mux.HandleFunc("GET /v1/vaults/{vault}/device-identity", deviceCapabilities.wrap(a.deviceIdentity))
	mux.HandleFunc("PUT /v1/vaults/{vault}/device-capabilities", deviceCapabilities.wrap(a.setDeviceCapability))
	mux.HandleFunc("GET /v1/vaults/{vault}/device-capabilities", deviceCapabilities.wrap(a.deviceCapabilities))
	mux.HandleFunc("GET /v1/vaults/{vault}/device-capabilities/self", deviceCapabilities.wrap(a.ownDeviceCapability))
	mux.HandleFunc("GET /v1/vaults/{vault}/folder-mode", deviceCapabilities.wrap(a.folderMode))
	mux.HandleFunc("GET /v1/vaults/{vault}/changes", bulk.wrap(a.changes))
	mux.HandleFunc("GET /v1/vaults/{vault}/snapshot", bulk.wrap(a.snapshot))
	mux.HandleFunc("GET /v1/vaults/{vault}/cursor", bulk.wrap(a.vaultCursor))
	mux.HandleFunc("GET /v1/vaults/{vault}/recovery", recovery.wrap(a.getRecovery))
	mux.HandleFunc("PUT /v1/vaults/{vault}/recovery", recovery.wrap(a.setRecovery))
	mux.HandleFunc("GET /v1/vaults/{vault}/revisions/{cursor}", bulk.wrap(a.revision))
	mux.HandleFunc("GET /v1/vaults/{vault}/revisions/{cursor}/digest", bulk.wrap(a.revisionDigest))
	mux.HandleFunc("GET /v1/vaults/{vault}/files/{file}/revisions", bulk.wrap(a.history))
	folderBackend, _ := a.Backend.(folderRevisionBackend)
	folderEvent, _ := a.Backend.(folderEventBackend)
	folderCursor, _ := a.Backend.(folderCursorBackend)
	folderAPI := a
	_, folderAPI.cursorPrecondition = a.Backend.(interface{ SupportsVaultCursorPrecondition() })
	folderAPI.Backend = folderRevisionAdapter{Backend: a.Backend, folder: folderBackend, event: folderEvent, cursor: folderCursor}
	folderAPI.folderProtocol = true
	mux.HandleFunc("POST /v2/vaults/{vault}/ws-ticket", tickets.wrap(folderAPI.issueEventTicket))
	mux.HandleFunc("GET /v2/vaults/{vault}/events", streams.wrap(folderAPI.eventStream))
	mux.HandleFunc("POST /v2/vaults/{vault}/operations", bulk.wrap(folderAPI.write))
	mux.HandleFunc("POST /v2/vaults/{vault}/operations/{operation}/cancel", cancellations.wrap(folderAPI.cancelOperation))
	mux.HandleFunc("GET /v2/vaults/{vault}/operations/{operation}/cancel", cancellations.wrap(folderAPI.verifyCancellation))
	mux.HandleFunc("GET /v2/vaults/{vault}/changes", bulk.wrap(folderAPI.changes))
	mux.HandleFunc("GET /v2/vaults/{vault}/snapshot", bulk.wrap(folderAPI.snapshot))
	mux.HandleFunc("GET /v2/vaults/{vault}/cursor", bulk.wrap(folderAPI.vaultCursor))
	mux.HandleFunc("GET /v2/vaults/{vault}/revisions/{cursor}", bulk.wrap(folderAPI.revision))
	mux.HandleFunc("GET /v2/vaults/{vault}/revisions/{cursor}/digest", bulk.wrap(folderAPI.revisionDigest))
	mux.HandleFunc("GET /v2/vaults/{vault}/files/{file}/revisions", bulk.wrap(folderAPI.history))
	return mux
}

// deviceIdentity reports the identity resolved from the presented credential.
// It is a point-in-time observation, not an attestation of the client or server.
func (a API) deviceIdentity(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(struct {
		VaultID  string `json:"vault_id"`
		DeviceID string `json:"device_id"`
	}{r.PathValue("vault"), device})
}

// This advertises only guarantees implemented by this server process. It
// cannot establish that every instance behind a proxy runs the same version.
func (a API) capabilities(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	cancellation := 0
	if _, ok := a.Backend.(cancelBackend); ok {
		cancellation = 1
	}
	cancellationReadback := 0
	if _, ok := a.Backend.(cancellationVerifier); ok {
		cancellationReadback = 1
	}
	snapshot := 0
	if _, ok := a.Backend.(snapshotBackend); ok {
		snapshot = 1
	}
	digest := 0
	if _, ok := a.Backend.(historyBackend); ok {
		digest = 1
	}
	devices := 0
	if _, ok := a.Backend.(deviceCapabilityBackend); ok {
		devices = 1
	}
	deviceReadback := 0
	if _, ok := a.Backend.(deviceCapabilityReadback); ok {
		deviceReadback = 1
	}
	folderMode := 0
	folderREST := 0
	cursorPrecondition := 0
	legacyCursorPrecondition := 0
	if _, ok := a.Backend.(interface{ SupportsLegacyVaultCursorPrecondition() }); ok {
		legacyCursorPrecondition = 1
	}
	if _, ok := a.Backend.(folderRevisionBackend); ok {
		folderREST = 1
		if _, ok := a.Backend.(interface{ SupportsVaultCursorPrecondition() }); ok {
			cursorPrecondition = 1
		}
	}
	folderEvents := 0
	if _, ok := a.Backend.(folderEventBackend); ok {
		folderEvents = 1
	}
	revisionProtocol := 1
	if backend, ok := a.Backend.(folderModeBackend); ok {
		folderMode = 1
		enabled, err := backend.FolderV4Mode(r.Context(), r.PathValue("vault"), device)
		if err != nil {
			recoveryError(w, err)
			return
		}
		if enabled {
			revisionProtocol = 0
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(struct {
		Version                  int `json:"version"`
		OperationCancellation    int `json:"operation_cancellation"`
		RevisionProtocol         int `json:"revision_protocol"`
		Snapshot                 int `json:"snapshot"`
		RevisionDigest           int `json:"revision_digest"`
		CancellationReadback     int `json:"cancellation_readback"`
		DeviceCapabilities       int `json:"device_capabilities"`
		DeviceCapabilityReadback int `json:"device_capability_readback"`
		FolderModeReadback       int `json:"folder_mode_readback"`
		FolderRevisionREST       int `json:"folder_revision_rest"`
		FolderEvents             int `json:"folder_events"`
		VaultCursorPrecondition  int `json:"vault_cursor_precondition"`
		LegacyCursorPrecondition int `json:"legacy_cursor_precondition"`
	}{Version: 1, OperationCancellation: cancellation, RevisionProtocol: revisionProtocol, Snapshot: snapshot, RevisionDigest: digest, CancellationReadback: cancellationReadback, DeviceCapabilities: devices, DeviceCapabilityReadback: deviceReadback, FolderModeReadback: folderMode, FolderRevisionREST: folderREST, FolderEvents: folderEvents, VaultCursorPrecondition: cursorPrecondition, LegacyCursorPrecondition: legacyCursorPrecondition})
}

type snapshotBackend interface {
	SnapshotPage(context.Context, string, string, *int64, *string) (int64, []store.Revision, error)
}

type cursorBackend interface {
	VaultCursor(context.Context, string, string) (int64, error)
}

func (a API) vaultCursor(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	backend, ok := a.Backend.(cursorBackend)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	cursor, err := backend.VaultCursor(r.Context(), r.PathValue("vault"), device)
	if err != nil {
		recoveryError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(struct {
		Cursor int64 `json:"cursor,string"`
	}{cursor})
}

func (a API) snapshot(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	backend, ok := a.Backend.(snapshotBackend)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	var cut *int64
	if values, exists := r.URL.Query()["cut"]; exists {
		if len(values) != 1 {
			http.Error(w, "invalid cursor", http.StatusBadRequest)
			return
		}
		value, err := parseCursor(values[0], true)
		if err != nil {
			http.Error(w, "invalid cursor", http.StatusBadRequest)
			return
		}
		cut = &value
	}
	var after *string
	if values, exists := r.URL.Query()["after"]; exists {
		if len(values) != 1 || !uuidPattern.MatchString(values[0]) || cut == nil {
			http.Error(w, "invalid file cursor", http.StatusBadRequest)
			return
		}
		after = &values[0]
	}
	selected, items, err := backend.SnapshotPage(r.Context(), r.PathValue("vault"), device, cut, after)
	if err != nil {
		recoveryError(w, err)
		return
	}
	if items == nil {
		items = []store.Revision{}
	}
	next := ""
	if len(items) > 0 {
		next = items[len(items)-1].FileID
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(struct {
		Cut   int64            `json:"cut,string"`
		Items []store.Revision `json:"items"`
		Next  string           `json:"next_after"`
	}{selected, items, next})
}

type historyBackend interface {
	Revision(context.Context, string, string, int64) (store.Revision, error)
	History(context.Context, string, string, string, int64) ([]store.Revision, error)
}

func parseCursor(value string, allowZero bool) (int64, error) {
	cursor, err := strconv.ParseInt(value, 10, 64)
	if err != nil || cursor < 0 || (!allowZero && cursor == 0) || strconv.FormatInt(cursor, 10) != value {
		return 0, store.ErrInvalid
	}
	return cursor, nil
}
func (a API) revision(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	backend, ok := a.Backend.(historyBackend)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	cursor, err := parseCursor(r.PathValue("cursor"), false)
	if err != nil {
		http.Error(w, "invalid cursor", http.StatusBadRequest)
		return
	}
	rev, err := backend.Revision(r.Context(), r.PathValue("vault"), device, cursor)
	if err != nil {
		recoveryError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(rev)
}

func (a API) revisionDigest(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	backend, ok := a.Backend.(historyBackend)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	cursor, err := parseCursor(r.PathValue("cursor"), false)
	if err != nil {
		http.Error(w, "invalid cursor", http.StatusBadRequest)
		return
	}
	rev, err := backend.Revision(r.Context(), r.PathValue("vault"), device, cursor)
	if err != nil {
		recoveryError(w, err)
		return
	}
	digest := store.RevisionDigest(r.PathValue("vault"), rev)
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(struct {
		Cursor int64  `json:"cursor,string"`
		Digest []byte `json:"digest"`
	}{cursor, digest[:]})
}
func (a API) history(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	backend, ok := a.Backend.(historyBackend)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	file := r.PathValue("file")
	if !uuidPattern.MatchString(file) {
		http.Error(w, "invalid file", http.StatusBadRequest)
		return
	}
	value := r.URL.Query().Get("before")
	if value == "" {
		value = "0"
	}
	before, err := parseCursor(value, true)
	if err != nil {
		http.Error(w, "invalid cursor", http.StatusBadRequest)
		return
	}
	rows, err := backend.History(r.Context(), r.PathValue("vault"), device, file, before)
	if err != nil {
		recoveryError(w, err)
		return
	}
	if rows == nil {
		rows = []store.Revision{}
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(rows)
}

type recoveryBackend interface {
	SetRecovery(context.Context, string, string, store.RecoveryEnvelope) error
	GetRecovery(context.Context, string, string) (store.RecoveryEnvelope, error)
}
type recoveryBody struct {
	Version    int    `json:"version"`
	VaultID    string `json:"vault_id"`
	KDF        string `json:"kdf"`
	Salt       string `json:"salt"`
	Nonce      string `json:"nonce"`
	Ciphertext string `json:"ciphertext"`
}

// Security-sensitive small objects require exact, unique member names. Decode
// directly into the supplied fields and reject trailing JSON before acting.
func decodeExactObject(decoder *json.Decoder, fields map[string]any) error {
	invalid := errors.New("invalid JSON object")
	start, err := decoder.Token()
	if err != nil {
		return err
	}
	if start != json.Delim('{') {
		return invalid
	}
	seen := make(map[string]bool, len(fields))
	for decoder.More() {
		token, err := decoder.Token()
		if err != nil {
			return err
		}
		name, ok := token.(string)
		field, exists := fields[name]
		if !ok || !exists || seen[name] {
			return invalid
		}
		seen[name] = true
		if err = decoder.Decode(field); err != nil {
			return err
		}
	}
	end, err := decoder.Token()
	if err != nil {
		return err
	}
	if end != json.Delim('}') || len(seen) != len(fields) {
		return invalid
	}
	if err = decoder.Decode(&struct{}{}); err != io.EOF {
		return invalid
	}
	return nil
}

func recoveryError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrUnauthorized):
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	case errors.Is(err, store.ErrNotFound):
		http.Error(w, "not found", http.StatusNotFound)
	case errors.Is(err, store.ErrInvalid):
		http.Error(w, "invalid request", http.StatusBadRequest)
	case errors.Is(err, store.ErrConflict):
		http.Error(w, "conflict", http.StatusConflict)
	default:
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
	}
}

func (a API) getRecovery(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	backend, ok := a.Backend.(recoveryBackend)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	e, err := backend.GetRecovery(r.Context(), r.PathValue("vault"), device)
	if err != nil {
		recoveryError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(recoveryBody{Version: e.Version, VaultID: r.PathValue("vault"), KDF: e.KDF, Salt: base64.RawURLEncoding.EncodeToString(e.Salt), Nonce: base64.RawURLEncoding.EncodeToString(e.Nonce), Ciphertext: base64.RawURLEncoding.EncodeToString(e.Ciphertext)})
}

func (a API) setRecovery(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	backend, ok := a.Backend.(recoveryBackend)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 2048)
	decoder := json.NewDecoder(r.Body)
	var body recoveryBody
	if err := decodeExactObject(decoder, map[string]any{"version": &body.Version, "vault_id": &body.VaultID, "kdf": &body.KDF, "salt": &body.Salt, "nonce": &body.Nonce, "ciphertext": &body.Ciphertext}); err != nil {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	if body.VaultID != r.PathValue("vault") {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	decode := func(value string, size int) ([]byte, bool) {
		data, err := base64.RawURLEncoding.DecodeString(value)
		return data, err == nil && len(data) == size && base64.RawURLEncoding.EncodeToString(data) == value
	}
	salt, ok1 := decode(body.Salt, 16)
	nonce, ok2 := decode(body.Nonce, 12)
	ciphertext, ok3 := decode(body.Ciphertext, 48)
	if !ok1 || !ok2 || !ok3 {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	err := backend.SetRecovery(r.Context(), body.VaultID, device, store.RecoveryEnvelope{Version: body.Version, KDF: body.KDF, Salt: salt, Nonce: nonce, Ciphertext: ciphertext})
	if err != nil {
		recoveryError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

type pairingBackend interface {
	RedeemPairing(context.Context, []byte) (store.PairingResult, error)
}

type retryablePairingBackend interface {
	RedeemPairingRetryable(context.Context, []byte, string, []byte) (store.PairingResult, error)
}

type folderPairingBackend interface {
	RedeemPairingWithFolderSupport(context.Context, []byte, string, []byte) (store.PairingResult, error)
}

type cancelPairingBackend interface {
	CancelPairingRetryable(context.Context, []byte, string, []byte) error
}

func pairingRequest(w http.ResponseWriter, r *http.Request) (code []byte, device string, token []byte, ok bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 1024)
	var input struct{ Code, DeviceID, Token string }
	if err := decodeExactObject(json.NewDecoder(r.Body), map[string]any{"code": &input.Code, "device_id": &input.DeviceID, "token": &input.Token}); err != nil {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return nil, "", nil, false
	}
	decode := func(value string) ([]byte, bool) {
		b, err := base64.RawURLEncoding.DecodeString(value)
		return b, err == nil && len(b) == 32 && base64.RawURLEncoding.EncodeToString(b) == value
	}
	code, codeOK := decode(input.Code)
	token, tokenOK := decode(input.Token)
	if !codeOK || !tokenOK || !uuidPattern.MatchString(input.DeviceID) {
		clear(code)
		clear(token)
		http.Error(w, "invalid pairing", http.StatusUnauthorized)
		return nil, "", nil, false
	}
	return code, input.DeviceID, token, true
}

func (a API) cancelPairingRetryable(w http.ResponseWriter, r *http.Request) {
	backend, ok := a.Backend.(cancelPairingBackend)
	if !ok {
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	a.cancelPairingBound(w, r, backend.CancelPairingRetryable)
}

func (a API) cancelPairingForVault(w http.ResponseWriter, r *http.Request) {
	backend, ok := a.Backend.(interface {
		CancelPairingForVault(context.Context, []byte, string, []byte, string) error
	})
	vault := r.PathValue("vault")
	if !ok || !uuidPattern.MatchString(vault) {
		w.Header().Set("Cache-Control", "no-store")
		if !ok {
			http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		} else {
			http.Error(w, "invalid pairing", http.StatusUnauthorized)
		}
		return
	}
	a.cancelPairingBound(w, r, func(ctx context.Context, code []byte, device string, token []byte) error {
		return backend.CancelPairingForVault(ctx, code, device, token, vault)
	})
}

func (a API) cancelPairingBound(w http.ResponseWriter, r *http.Request, cancel func(context.Context, []byte, string, []byte) error) {
	w.Header().Set("Cache-Control", "no-store")
	code, device, token, ok := pairingRequest(w, r)
	if !ok {
		return
	}
	defer clear(code)
	defer clear(token)
	if err := cancel(r.Context(), code, device, token); err != nil {
		switch {
		case errors.Is(err, store.ErrUnauthorized):
			http.Error(w, "invalid pairing", http.StatusUnauthorized)
		case errors.Is(err, store.ErrConflict):
			http.Error(w, "pairing already consumed", http.StatusConflict)
		default:
			http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		}
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// The requester must persist the invitation, identity and credential before
// sending this request. This endpoint does not provide client-side durability.
func (a API) redeemRetryable(w http.ResponseWriter, r *http.Request) {
	backend, ok := a.Backend.(retryablePairingBackend)
	if !ok {
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	a.redeemBound(w, r, backend.RedeemPairingRetryable)
}

func (a API) redeemForVault(w http.ResponseWriter, r *http.Request) {
	backend, ok := a.Backend.(interface {
		RedeemPairingForVault(context.Context, []byte, string, []byte, string) (store.PairingResult, error)
	})
	if !ok {
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	vault := r.PathValue("vault")
	if !uuidPattern.MatchString(vault) {
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "invalid pairing", http.StatusUnauthorized)
		return
	}
	a.redeemBound(w, r, func(ctx context.Context, code []byte, device string, token []byte) (store.PairingResult, error) {
		result, err := backend.RedeemPairingForVault(ctx, code, device, token, vault)
		if err == nil && result.VaultID != vault {
			return store.PairingResult{}, store.ErrUnauthorized
		}
		return result, err
	})
}

// This separate route binds a folder-v4 declaration to the redemption. It is
// reserved for clients that implement the full protocol; it is not attestation.
func (a API) redeemFolderV4(w http.ResponseWriter, r *http.Request) {
	backend, ok := a.Backend.(folderPairingBackend)
	if !ok {
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	a.redeemBound(w, r, backend.RedeemPairingWithFolderSupport)
}

func (a API) redeemBound(w http.ResponseWriter, r *http.Request, redeem func(context.Context, []byte, string, []byte) (store.PairingResult, error)) {
	w.Header().Set("Cache-Control", "no-store")
	code, device, token, ok := pairingRequest(w, r)
	if !ok {
		return
	}
	defer clear(code)
	defer clear(token)
	result, err := redeem(r.Context(), code, device, token)
	if err != nil {
		if errors.Is(err, store.ErrUnauthorized) {
			http.Error(w, "invalid pairing", http.StatusUnauthorized)
		} else {
			http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		}
		return
	}
	if !uuidPattern.MatchString(result.VaultID) || result.DeviceID != device {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(struct {
		VaultID  string `json:"vault_id"`
		DeviceID string `json:"device_id"`
	}{result.VaultID, result.DeviceID})
}

func (a API) redeem(w http.ResponseWriter, r *http.Request) {
	backend, ok := a.Backend.(pairingBackend)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1024)
	decoder := json.NewDecoder(r.Body)
	var input struct {
		Code string `json:"code"`
	}
	if err := decodeExactObject(decoder, map[string]any{"code": &input.Code}); err != nil {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	code, err := base64.RawURLEncoding.DecodeString(input.Code)
	if err != nil || len(code) != 32 || base64.RawURLEncoding.EncodeToString(code) != input.Code {
		http.Error(w, "invalid code", http.StatusUnauthorized)
		return
	}
	result, err := backend.RedeemPairing(r.Context(), code)
	if err != nil {
		if errors.Is(err, store.ErrUnauthorized) {
			http.Error(w, "invalid code", http.StatusUnauthorized)
		} else {
			http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		}
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(struct {
		VaultID  string `json:"vault_id"`
		DeviceID string `json:"device_id"`
		Token    string `json:"token"`
	}{result.VaultID, result.DeviceID, base64.RawURLEncoding.EncodeToString(result.Token)})
}

func (a API) device(w http.ResponseWriter, r *http.Request) (string, bool) {
	vault := r.PathValue("vault")
	if !uuidPattern.MatchString(vault) {
		http.Error(w, "invalid vault", http.StatusBadRequest)
		return "", false
	}
	if a.authFailures != nil && a.authFailures.blocked(r.RemoteAddr) {
		w.Header().Set("Retry-After", "60")
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "too many requests", http.StatusTooManyRequests)
		return "", false
	}
	if a.authGate != nil {
		select {
		case a.authGate <- struct{}{}:
			defer func() { <-a.authGate }()
		default:
			w.Header().Set("Retry-After", "1")
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "too many requests", http.StatusTooManyRequests)
			return "", false
		}
	}
	unauthorized := func() {
		if a.authFailures != nil {
			a.authFailures.allow(r.RemoteAddr)
		}
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	}
	header := r.Header.Get("Authorization")
	if !strings.HasPrefix(header, "Bearer ") {
		unauthorized()
		return "", false
	}
	token, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(header, "Bearer "))
	if err != nil || len(token) != 32 {
		unauthorized()
		return "", false
	}
	device, err := a.Backend.Authenticate(r.Context(), vault, token)
	if err != nil {
		if errors.Is(err, store.ErrUnauthorized) {
			unauthorized()
		} else {
			http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		}
		return "", false
	}
	return device, true
}

type writeRequest struct {
	ID              string `json:"operation_id"`
	FileID          string `json:"file_id"`
	Base            int64  `json:"base_revision,string"`
	Kind            string `json:"kind"`
	ProtocolVersion int    `json:"protocol_version"`
	PayloadFormat   *int   `json:"payload_format,omitempty"`
	Nonce           []byte `json:"nonce"`
	Ciphertext      []byte `json:"ciphertext"`
}

// Decode each field once. encoding/json otherwise silently accepts duplicate
// object names, which can make proxies and the server interpret a write
// differently. Ciphertext is decoded directly without buffering a second copy.
func decodeWriteRequest(decoder *json.Decoder) (writeRequest, error) {
	var req writeRequest
	invalid := errors.New("invalid write request")
	start, err := decoder.Token()
	if err != nil {
		return req, err
	}
	if start != json.Delim('{') {
		return req, invalid
	}
	seen := make(map[string]bool, 7)
	for decoder.More() {
		token, err := decoder.Token()
		if err != nil {
			return req, err
		}
		name, ok := token.(string)
		if !ok || seen[name] {
			return req, invalid
		}
		seen[name] = true
		switch name {
		case "operation_id":
			err = decoder.Decode(&req.ID)
		case "file_id":
			err = decoder.Decode(&req.FileID)
		case "kind":
			err = decoder.Decode(&req.Kind)
		case "protocol_version":
			err = decoder.Decode(&req.ProtocolVersion)
		case "payload_format":
			err = decoder.Decode(&req.PayloadFormat)
		case "nonce":
			err = decoder.Decode(&req.Nonce)
		case "ciphertext":
			err = decoder.Decode(&req.Ciphertext)
		case "base_revision":
			var value string
			if err = decoder.Decode(&value); err == nil {
				req.Base, err = strconv.ParseInt(value, 10, 64)
				if err == nil && (req.Base < 0 || strconv.FormatInt(req.Base, 10) != value) {
					err = invalid
				}
			}
		default:
			return req, invalid
		}
		if err != nil {
			return req, err
		}
	}
	end, err := decoder.Token()
	if err != nil {
		return req, err
	}
	validFormat := (req.ProtocolVersion == 1 && len(seen) == 7 && !seen["payload_format"]) || (req.ProtocolVersion == 2 && len(seen) == 8 && req.PayloadFormat != nil && *req.PayloadFormat >= 1 && *req.PayloadFormat <= 4)
	if end != json.Delim('}') || !validFormat {
		return req, invalid
	}
	return req, nil
}

func (a API) write(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxRequest)
	decoder := json.NewDecoder(r.Body)
	req, err := decodeWriteRequest(decoder)
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			http.Error(w, "request too large", http.StatusRequestEntityTooLarge)
		} else {
			http.Error(w, "invalid request", http.StatusBadRequest)
		}
		return
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	if !uuidPattern.MatchString(req.ID) || !uuidPattern.MatchString(req.FileID) {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	if req.ProtocolVersion == 2 && !a.folderProtocol {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	var expected int64
	checkVaultCursor := false
	if values := r.Header.Values("Jasync-If-Vault-Cursor"); len(values) != 0 {
		if len(values) != 1 || (a.folderProtocol && req.ProtocolVersion != 2) || (!a.folderProtocol && req.ProtocolVersion != 1) {
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		if !a.cursorPrecondition {
			http.Error(w, "service unavailable", http.StatusServiceUnavailable)
			return
		}
		value, err := parseCursor(values[0], true)
		if err != nil {
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		expected = value
		checkVaultCursor = true
	}
	format := 0
	if req.PayloadFormat != nil {
		format = *req.PayloadFormat
	}
	op := store.Operation{VaultID: r.PathValue("vault"), DeviceID: device, ID: req.ID, FileID: req.FileID, Base: req.Base, Kind: req.Kind, ProtocolVersion: req.ProtocolVersion, PayloadFormat: format, ExpectedVaultCursor: expected, CheckVaultCursor: checkVaultCursor, Nonce: req.Nonce, Ciphertext: req.Ciphertext}
	cursor, err := a.Backend.Apply(r.Context(), op)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrInvalid):
			http.Error(w, "invalid request", http.StatusBadRequest)
		case errors.Is(err, store.ErrUnauthorized):
			http.Error(w, "unauthorized", http.StatusUnauthorized)
		case errors.Is(err, store.ErrConflict), errors.Is(err, store.ErrOperationReuse), errors.Is(err, store.ErrCancelled):
			http.Error(w, "conflict", http.StatusConflict)
		case errors.Is(err, store.ErrQuota):
			http.Error(w, "quota exceeded", http.StatusTooManyRequests)
		default:
			http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		}
		return
	}
	a.events.publish(op.VaultID, a.folderProtocol)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(struct {
		Cursor int64 `json:"cursor,string"`
	}{cursor})
}

type cancelBackend interface {
	CancelOperation(context.Context, string, string, string) error
}

type cancellationVerifier interface {
	VerifyCancellation(context.Context, string, string, string) error
}

func (a API) verifyCancellation(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	opID := r.PathValue("operation")
	if !uuidPattern.MatchString(opID) {
		http.Error(w, "invalid operation", http.StatusBadRequest)
		return
	}
	backend, ok := a.Backend.(cancellationVerifier)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	if err := backend.VerifyCancellation(r.Context(), r.PathValue("vault"), device, opID); err != nil {
		recoveryError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

func (a API) cancelOperation(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	opID := r.PathValue("operation")
	if !uuidPattern.MatchString(opID) {
		http.Error(w, "invalid operation", http.StatusBadRequest)
		return
	}
	backend, ok := a.Backend.(cancelBackend)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	if err := backend.CancelOperation(r.Context(), r.PathValue("vault"), device, opID); err != nil {
		switch {
		case errors.Is(err, store.ErrUnauthorized):
			http.Error(w, "unauthorized", http.StatusUnauthorized)
		case errors.Is(err, store.ErrConflict):
			http.Error(w, "already committed or unavailable", http.StatusConflict)
		case errors.Is(err, store.ErrQuota):
			http.Error(w, "cancellation quota exceeded", http.StatusTooManyRequests)
		default:
			http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		}
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

func (a API) changes(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	after := r.URL.Query().Get("after")
	if after == "" {
		after = "0"
	}
	cursor, err := strconv.ParseInt(after, 10, 64)
	if err != nil || cursor < 0 || strconv.FormatInt(cursor, 10) != after {
		http.Error(w, "invalid cursor", http.StatusBadRequest)
		return
	}
	// Return one revision per page until a byte-bounded paging design exists.
	rows, err := a.Backend.Changes(r.Context(), r.PathValue("vault"), device, cursor, 1)
	if err != nil {
		if errors.Is(err, store.ErrUnauthorized) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
		} else if errors.Is(err, store.ErrInvalid) {
			http.Error(w, "invalid cursor", http.StatusBadRequest)
		} else {
			http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		}
		return
	}
	if rows == nil {
		rows = []store.Revision{}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(rows)
}
