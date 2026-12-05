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

type API struct{ Backend Backend }

var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

const maxRequest = 36 * 1024 * 1024

func (a API) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("POST /v1/pair/redeem", newPairingLimiter().wrap(a.redeem))
	mux.HandleFunc("POST /v1/vaults/{vault}/operations", a.write)
	mux.HandleFunc("GET /v1/vaults/{vault}/changes", a.changes)
	mux.HandleFunc("GET /v1/vaults/{vault}/recovery", a.getRecovery)
	mux.HandleFunc("PUT /v1/vaults/{vault}/recovery", a.setRecovery)
	mux.HandleFunc("GET /v1/vaults/{vault}/revisions/{cursor}", a.revision)
	mux.HandleFunc("GET /v1/vaults/{vault}/files/{file}/revisions", a.history)
	return mux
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
	decoder.DisallowUnknownFields()
	var body recoveryBody
	if err := decoder.Decode(&body); err != nil {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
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

func (a API) redeem(w http.ResponseWriter, r *http.Request) {
	backend, ok := a.Backend.(pairingBackend)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1024)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	var input struct {
		Code string `json:"code"`
	}
	if err := decoder.Decode(&input); err != nil {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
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
	header := r.Header.Get("Authorization")
	if !strings.HasPrefix(header, "Bearer ") {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return "", false
	}
	token, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(header, "Bearer "))
	if err != nil || len(token) != 32 {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return "", false
	}
	device, err := a.Backend.Authenticate(r.Context(), vault, token)
	if err != nil {
		if errors.Is(err, store.ErrUnauthorized) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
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
	Nonce           []byte `json:"nonce"`
	Ciphertext      []byte `json:"ciphertext"`
}

func (a API) write(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxRequest)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	var req writeRequest
	err := decoder.Decode(&req)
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
	op := store.Operation{VaultID: r.PathValue("vault"), DeviceID: device, ID: req.ID, FileID: req.FileID, Base: req.Base, Kind: req.Kind, ProtocolVersion: req.ProtocolVersion, Nonce: req.Nonce, Ciphertext: req.Ciphertext}
	cursor, err := a.Backend.Apply(r.Context(), op)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrInvalid):
			http.Error(w, "invalid request", http.StatusBadRequest)
		case errors.Is(err, store.ErrUnauthorized):
			http.Error(w, "unauthorized", http.StatusUnauthorized)
		case errors.Is(err, store.ErrConflict), errors.Is(err, store.ErrOperationReuse):
			http.Error(w, "conflict", http.StatusConflict)
		default:
			http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		}
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(struct {
		Cursor int64 `json:"cursor,string"`
	}{cursor})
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
