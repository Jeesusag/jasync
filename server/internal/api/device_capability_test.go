package api

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"jasync/server/internal/store"
)

type deviceCapabilityFake struct {
	fakeBackend
	writes                int
	seenVault, seenDevice string
	supported             bool
}

func (b *deviceCapabilityFake) SetFolderCapability(_ context.Context, v, d string, supported bool) error {
	b.writes++
	b.seenVault = v
	b.seenDevice = d
	b.supported = supported
	return nil
}
func (b *deviceCapabilityFake) FolderCapabilities(_ context.Context, v, d string) ([]store.DeviceFolderCapability, error) {
	b.seenVault = v
	b.seenDevice = d
	return []store.DeviceFolderCapability{{DeviceID: d, FolderV4: nil}}, nil
}
func (b *deviceCapabilityFake) OwnFolderCapability(_ context.Context, v, d string) (*bool, error) {
	b.seenVault = v
	b.seenDevice = d
	if b.writes == 0 {
		return nil, nil
	}
	value := b.supported
	return &value, nil
}
func (b *deviceCapabilityFake) FolderV4Mode(_ context.Context, v, d string) (bool, error) {
	b.seenVault = v
	b.seenDevice = d
	return b.supported, nil
}

func TestDeviceCapabilityContract(t *testing.T) {
	b := &deviceCapabilityFake{}
	handler := (API{Backend: b}).Handler()
	token := make([]byte, 32)
	token[0] = 42
	request := func(method, body string, auth bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/v1/vaults/"+vault+"/device-capabilities", strings.NewReader(body))
		if auth {
			r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	if w := request(http.MethodGet, "", false); w.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated: %d", w.Code)
	}
	capRequest := httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/capabilities", nil)
	capRequest.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
	capResponse := httptest.NewRecorder()
	handler.ServeHTTP(capResponse, capRequest)
	if capResponse.Code != http.StatusOK || !strings.Contains(capResponse.Body.String(), `"device_capabilities":1`) || !strings.Contains(capResponse.Body.String(), `"device_capability_readback":1`) || !strings.Contains(capResponse.Body.String(), `"folder_mode_readback":1`) {
		t.Fatalf("capability advertisement: %d", capResponse.Code)
	}
	selfRequest := func(auth bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/device-capabilities/self", nil)
		if auth {
			r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	if w := selfRequest(false); w.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated readback: %d", w.Code)
	}
	if w := selfRequest(true); w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-store" || strings.TrimSpace(w.Body.String()) != `{"folder_v4":null}` {
		t.Fatalf("unknown readback: %d", w.Code)
	}
	for _, body := range []string{`{}`, `{"folder_v4":null}`, `{"folder_v4":true,"folder_v4":false}`, `{"folder_v4":true,"folder_\u00764":false}`, `{"folder_v4":true,"extra":0}`, `{"folder_v4":"true"}`, `{"folder_v4":true} {}`} {
		if w := request(http.MethodPut, body, true); w.Code != http.StatusBadRequest {
			t.Fatalf("invalid declaration accepted: %d", w.Code)
		}
	}
	if b.writes != 0 {
		t.Fatal("invalid declaration reached backend")
	}
	w := request(http.MethodPut, `{"folder_v4":true}`, true)
	if w.Code != http.StatusNoContent || w.Header().Get("Cache-Control") != "no-store" || b.writes != 1 || !b.supported || b.seenVault != vault || b.seenDevice != device {
		t.Fatalf("declaration: %d", w.Code)
	}
	if w := selfRequest(true); w.Code != http.StatusOK || strings.TrimSpace(w.Body.String()) != `{"folder_v4":true}` {
		t.Fatalf("declared readback: %d", w.Code)
	}
	modeRequest := httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/folder-mode", nil)
	modeResponse := httptest.NewRecorder()
	handler.ServeHTTP(modeResponse, modeRequest)
	if modeResponse.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated mode: %d", modeResponse.Code)
	}
	modeRequest = httptest.NewRequest(http.MethodGet, "/v1/vaults/"+vault+"/folder-mode", nil)
	modeRequest.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
	modeResponse = httptest.NewRecorder()
	handler.ServeHTTP(modeResponse, modeRequest)
	if modeResponse.Code != http.StatusOK || modeResponse.Header().Get("Cache-Control") != "no-store" || strings.TrimSpace(modeResponse.Body.String()) != `{"folder_v4_enabled":true}` || b.seenVault != vault || b.seenDevice != device {
		t.Fatalf("mode readback: %d", modeResponse.Code)
	}
	w = request(http.MethodGet, "", true)
	if w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Body.String(), `"folder_v4":null`) {
		t.Fatalf("inventory: %d %s", w.Code, w.Body.String())
	}
}
