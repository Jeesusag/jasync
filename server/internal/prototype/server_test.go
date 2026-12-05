package prototype

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

func TestSyntheticClientsExchangeEncryptedRevision(t *testing.T) {
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		t.Fatal(err)
	}
	plaintext := []byte("synthetic note")
	op := Operation{ID: "op-1", FileID: "file-1", Nonce: nonce, Ciphertext: gcm.Seal(nil, nonce, plaintext, []byte("file-1"))}
	server := httptest.NewServer(New().Handler())
	defer server.Close()
	body, err := json.Marshal(op)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.Post(server.URL+"/prototype/operations", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("write: %s", resp.Status)
	}
	resp2, err := http.Get(server.URL + "/prototype/files/file-1")
	if err != nil {
		t.Fatal(err)
	}
	defer resp2.Body.Close()
	data, err := io.ReadAll(resp2.Body)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(data, plaintext) {
		t.Fatal("plaintext exposed")
	}
	var rev Revision
	if err := json.Unmarshal(data, &rev); err != nil {
		t.Fatal(err)
	}
	got, err := gcm.Open(nil, rev.Operation.Nonce, rev.Operation.Ciphertext, []byte("file-1"))
	if err != nil || !bytes.Equal(got, plaintext) {
		t.Fatalf("decrypt: %q %v", got, err)
	}
	rev.Operation.Ciphertext[0] ^= 1
	if _, err := gcm.Open(nil, rev.Operation.Nonce, rev.Operation.Ciphertext, []byte("file-1")); err == nil {
		t.Fatal("tampering accepted")
	}
}

func TestIdempotencyAndConcurrentConflict(t *testing.T) {
	s := New()
	op := Operation{ID: "first", FileID: "f", Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
	first, err := s.Apply(op)
	if err != nil {
		t.Fatal(err)
	}
	first.Operation.Ciphertext[0] = 42
	retry, err := s.Apply(op)
	if err != nil || retry.Number != first.Number {
		t.Fatal("retry was not idempotent")
	}
	if retry.Operation.Ciphertext[0] != 0 {
		t.Fatal("caller modified the stored revision")
	}
	op.Ciphertext[0] = 1
	if _, err := s.Apply(op); err == nil {
		t.Fatal("reused id accepted")
	}
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, id := range []string{"a", "b"} {
		wg.Add(1)
		go func(id string) {
			defer wg.Done()
			_, err := s.Apply(Operation{ID: id, FileID: "f", Base: 1, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)})
			results <- err
		}(id)
	}
	wg.Wait()
	close(results)
	successes := 0
	for err := range results {
		if err == nil {
			successes++
		}
	}
	if successes != 1 {
		t.Fatalf("got %d successful concurrent writes", successes)
	}
}
