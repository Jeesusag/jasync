package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/jackc/pgx/v5"
	"jasync/server/internal/store"
	"jasync/server/migrations"
)

func TestSnapshotCutIsStableAcrossConcurrentWrites(t *testing.T) {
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
	v := "91000000-0000-4000-8000-000000000001"
	d := "92000000-0000-4000-8000-000000000001"
	files := []string{"93000000-0000-4000-8000-000000000001", "93000000-0000-4000-8000-000000000002"}
	token := make([]byte, 32)
	token[0] = 91
	db := store.Store{DB: conn}
	if err = db.Bootstrap(ctx, v, d, token); err != nil {
		t.Fatal(err)
	}
	operation := func(id, file string, base int64, kind string) store.Operation {
		return store.Operation{VaultID: v, DeviceID: d, ID: id, FileID: file, Base: base, Kind: kind, ProtocolVersion: 1, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
	}
	if _, err = db.Apply(ctx, operation("94000000-0000-4000-8000-000000000001", files[0], 0, "put")); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Apply(ctx, operation("94000000-0000-4000-8000-000000000002", files[1], 0, "put")); err != nil {
		t.Fatal(err)
	}
	handler := (API{Backend: db}).Handler()
	request := func(query string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/v1/vaults/"+v+"/snapshot"+query, nil)
		r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	type page struct {
		Cut   string           `json:"cut"`
		Items []store.Revision `json:"items"`
		Next  string           `json:"next_after"`
	}
	parse := func(w *httptest.ResponseRecorder) page {
		t.Helper()
		if w.Code != 200 {
			t.Fatalf("snapshot status %d", w.Code)
		}
		var result page
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	first := parse(request(""))
	if first.Cut != "2" || len(first.Items) != 1 || first.Items[0].FileID != files[0] || first.Next != files[0] {
		t.Fatalf("first page: %+v", first)
	}
	if _, err = db.Apply(ctx, operation("94000000-0000-4000-8000-000000000003", files[1], 2, "put")); err != nil {
		t.Fatal(err)
	}
	second := parse(request("?cut=2&after=" + first.Next))
	if second.Cut != "2" || len(second.Items) != 1 || second.Items[0].FileID != files[1] || second.Items[0].Cursor != 2 {
		t.Fatalf("second page: %+v", second)
	}
	last := parse(request("?cut=2&after=" + second.Next))
	if len(last.Items) != 0 || last.Next != "" {
		t.Fatalf("last page: %+v", last)
	}
	if w := request("?cut=99"); w.Code != 400 {
		t.Fatalf("future cut: %d", w.Code)
	}
	if w := request("?after=" + files[0]); w.Code != 400 {
		t.Fatalf("missing cut: %d", w.Code)
	}
	if _, err = db.Apply(ctx, operation("94000000-0000-4000-8000-000000000004", files[0], 1, "delete")); err != nil {
		t.Fatal(err)
	}
	deleted := parse(request(""))
	if deleted.Cut != "4" || len(deleted.Items) != 1 || deleted.Items[0].Kind != "delete" {
		t.Fatalf("tombstone snapshot: %+v", deleted)
	}
}
