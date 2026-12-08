package api

import (
	"context"
	"encoding/json"
	"net/http"

	"jasync/server/internal/store"
)

type deviceCapabilityBackend interface {
	SetFolderCapability(context.Context, string, string, bool) error
	FolderCapabilities(context.Context, string, string) ([]store.DeviceFolderCapability, error)
}
type deviceCapabilityReadback interface {
	OwnFolderCapability(context.Context, string, string) (*bool, error)
}
type folderModeBackend interface {
	FolderV4Mode(context.Context, string, string) (bool, error)
}

func (a API) folderMode(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	backend, ok := a.Backend.(folderModeBackend)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	enabled, err := backend.FolderV4Mode(r.Context(), r.PathValue("vault"), device)
	if err != nil {
		recoveryError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(struct {
		FolderV4Enabled bool `json:"folder_v4_enabled"`
	}{enabled})
}

func (a API) ownDeviceCapability(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	backend, ok := a.Backend.(deviceCapabilityReadback)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	value, err := backend.OwnFolderCapability(r.Context(), r.PathValue("vault"), device)
	if err != nil {
		recoveryError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(struct {
		FolderV4 *bool `json:"folder_v4"`
	}{value})
}

// These endpoints only report authenticated device declarations. They do not
// enable new revision formats or prove what binary holds a device credential.
func (a API) setDeviceCapability(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	backend, ok := a.Backend.(deviceCapabilityBackend)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1024)
	var supported *bool
	if err := decodeExactObject(json.NewDecoder(r.Body), map[string]any{"folder_v4": &supported}); err != nil || supported == nil {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	if err := backend.SetFolderCapability(r.Context(), r.PathValue("vault"), device, *supported); err != nil {
		recoveryError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

func (a API) deviceCapabilities(w http.ResponseWriter, r *http.Request) {
	device, ok := a.device(w, r)
	if !ok {
		return
	}
	backend, ok := a.Backend.(deviceCapabilityBackend)
	if !ok {
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	items, err := backend.FolderCapabilities(r.Context(), r.PathValue("vault"), device)
	if err != nil {
		recoveryError(w, err)
		return
	}
	if items == nil {
		items = []store.DeviceFolderCapability{}
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(struct {
		Devices []store.DeviceFolderCapability `json:"devices"`
	}{items})
}
