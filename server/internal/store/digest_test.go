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

func TestDigestBindsV2PayloadFormat(t *testing.T) {
	a := Operation{VaultID: "v", DeviceID: "d", ID: "o", FileID: "f", Kind: "put", ProtocolVersion: 2, PayloadFormat: 4, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
	b := a
	b.PayloadFormat = 1
	if digest(a) == digest(b) {
		t.Fatal("payload format not bound")
	}
	format := 4
	r := Revision{DeviceID: a.DeviceID, OperationID: a.ID, FileID: a.FileID, Kind: a.Kind, ProtocolVersion: 2, PayloadFormat: &format, Nonce: a.Nonce, Ciphertext: a.Ciphertext}
	if RevisionDigest(a.VaultID, r) != digest(a) {
		t.Fatal("revision digest omitted format")
	}
}
