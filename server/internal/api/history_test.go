package api

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"testing"

	"github.com/jackc/pgx/v5"
	"jasync/server/internal/store"
	"jasync/server/migrations"
)

func TestHistoryAndRestorePostgres(t *testing.T) {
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
	v := "61000000-0000-4000-8000-000000000001"
	d := "62000000-0000-4000-8000-000000000001"
	f := "63000000-0000-4000-8000-000000000001"
	if _, err = conn.Exec(ctx, `INSERT INTO vaults(id) VALUES($1)`, v); err != nil {
		t.Fatal(err)
	}
	token := make([]byte, 32)
	if _, err = rand.Read(token); err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256(token)
	if _, err = conn.Exec(ctx, `INSERT INTO devices(id,vault_id,token_hash) VALUES($1,$2,$3)`, d, v, hash[:]); err != nil {
		t.Fatal(err)
	}
	handler := (API{Backend: store.Store{DB: conn}}).Handler()
	request := func(method, path string, body []byte) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, bytes.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	block, err := aes.NewCipher(bytes.Repeat([]byte{0x5a}, 32))
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	ids := []string{"64000000-0000-4000-8000-000000000001", "64000000-0000-4000-8000-000000000002", "64000000-0000-4000-8000-000000000003"}
	write := func(id string, base int64, text string) int {
		nonce := make([]byte, 12)
		if _, err := rand.Read(nonce); err != nil {
			t.Fatal(err)
		}
		aad, err := json.Marshal([]any{"jasync-envelope", 1, v, f, id, strconv.FormatInt(base, 10), "put"})
		if err != nil {
			t.Fatal(err)
		}
		body, err := json.Marshal(writeRequest{ID: id, FileID: f, Base: base, Kind: "put", ProtocolVersion: 1, Nonce: nonce, Ciphertext: gcm.Seal(nil, nonce, []byte(text), aad)})
		if err != nil {
			t.Fatal(err)
		}
		return request(http.MethodPost, "/v1/vaults/"+v+"/operations", body).Code
	}
	if write(ids[0], 0, "original") != 200 || write(ids[1], 1, "modified") != 200 {
		t.Fatal("could not write revisions")
	}
	path := "/v1/vaults/" + v + "/revisions/1"
	response := request(http.MethodGet, path, nil)
	if response.Code != 200 {
		t.Fatalf("revision: %d", response.Code)
	}
	var original store.Revision
	if err = json.Unmarshal(response.Body.Bytes(), &original); err != nil {
		t.Fatal(err)
	}
	aad, err := json.Marshal([]any{"jasync-envelope", 1, v, f, ids[0], "0", "put"})
	if err != nil {
		t.Fatal(err)
	}
	plain, err := gcm.Open(nil, original.Nonce, original.Ciphertext, aad)
	if err != nil || string(plain) != "original" {
		t.Fatal("original unavailable")
	}
	// Restoring uses a freshly encrypted new operation and the current base.
	if write(ids[2], 2, string(plain)) != 200 {
		t.Fatal("restore failed")
	}
	if write("64000000-0000-4000-8000-000000000004", 1, "stale") != 409 {
		t.Fatal("stale restore accepted")
	}
	for _, tc := range []struct {
		query string
		want  int64
	}{{"", 3}, {"?before=3", 2}, {"?before=2", 1}} {
		w := request(http.MethodGet, "/v1/vaults/"+v+"/files/"+f+"/revisions"+tc.query, nil)
		if w.Code != 200 {
			t.Fatalf("history status: %d", w.Code)
		}
		var rows []store.Revision
		if err = json.Unmarshal(w.Body.Bytes(), &rows); err != nil || len(rows) != 1 || rows[0].Cursor != tc.want {
			t.Fatalf("history page: %v %+v", err, rows)
		}
	}
	if w := request(http.MethodGet, "/v1/vaults/"+v+"/revisions/01", nil); w.Code != 400 {
		t.Fatal("invalid cursor accepted")
	}
	if w := request(http.MethodGet, "/v1/vaults/71000000-0000-4000-8000-000000000001/revisions/1", nil); w.Code != 401 {
		t.Fatal("cross-vault access accepted")
	}
	if err = (store.Store{DB: conn}).Revoke(ctx, v, d); err != nil {
		t.Fatal(err)
	}
	if w := request(http.MethodGet, path, nil); w.Code != 401 {
		t.Fatal("revoked access accepted")
	}
}
