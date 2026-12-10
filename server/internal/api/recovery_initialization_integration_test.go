package api

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/internal/store"
	"jasync/server/migrations"
)

func TestRecoveryInitializationAfterHistoryPostgres(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err = migrations.Apply(ctx, pool); err != nil {
		t.Fatal(err)
	}
	db := store.Store{DB: pool}
	h := (API{Backend: db}).Handler()
	for i := 0; i < 2; i++ {
		vault := []string{"1ee00000-0000-4000-8000-000000000001", "1ee00000-0000-4000-8000-000000000002"}[i]
		device := []string{"1ee00001-0000-4000-8000-000000000001", "1ee00001-0000-4000-8000-000000000002"}[i]
		token := bytes.Repeat([]byte{byte(0xf0 + i)}, 32)
		if err = db.Bootstrap(ctx, vault, device, token); err != nil {
			t.Fatal(err)
		}
		body, err := json.Marshal(map[string]any{"version": 1, "vault_id": vault, "kdf": store.RecoveryKDF, "salt": base64.RawURLEncoding.EncodeToString(make([]byte, 16)), "nonce": base64.RawURLEncoding.EncodeToString(make([]byte, 12)), "ciphertext": base64.RawURLEncoding.EncodeToString(make([]byte, 48))})
		if err != nil {
			t.Fatal(err)
		}
		request := func(method string, data []byte) int {
			t.Helper()
			r := httptest.NewRequest(method, "/v1/vaults/"+vault+"/recovery", bytes.NewReader(data))
			r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			return w.Code
		}
		op := store.Operation{VaultID: vault, DeviceID: device, ID: []string{"1ee00002-0000-4000-8000-000000000001", "1ee00002-0000-4000-8000-000000000002"}[i], FileID: []string{"1ee00003-0000-4000-8000-000000000001", "1ee00003-0000-4000-8000-000000000002"}[i], Kind: "put", ProtocolVersion: 1, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
		if i == 1 && request(http.MethodPut, body) != http.StatusNoContent {
			t.Fatal("initial recovery rejected")
		}
		if _, err = db.Apply(ctx, op); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			if got := request(http.MethodPut, body); got != http.StatusConflict {
				t.Fatalf("history without recovery: %d", got)
			}
			if got := request(http.MethodGet, nil); got != http.StatusNotFound {
				t.Fatalf("unexpected recovery: %d", got)
			}
			if _, err = pool.Exec(ctx, `UPDATE vaults SET cursor=0 WHERE id=$1`, vault); err != nil {
				t.Fatal(err)
			}
			if got := request(http.MethodPut, body); got != http.StatusConflict {
				t.Fatalf("history with rolled-back cursor: %d", got)
			}
		} else if got := request(http.MethodPut, body); got != http.StatusNoContent {
			t.Fatalf("identical retry: %d", got)
		}
	}
}
