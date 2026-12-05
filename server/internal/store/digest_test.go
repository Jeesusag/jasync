package store

import "testing"

func TestDigestSeparatesOperationFields(t *testing.T) {
	a := Operation{VaultID: "a", DeviceID: "bc", Base: 2, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
	b := a
	b.VaultID, b.DeviceID = "ab", "c"
	if digest(a) == digest(b) {
		t.Fatal("ambiguous fields produced the same digest")
	}
	b = a
	b.Base++
	if digest(a) == digest(b) {
		t.Fatal("base revision was not bound")
	}
}
