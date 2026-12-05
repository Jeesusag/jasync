// Package prototype implements a volatile, local-only synthetic experiment.
// It is not a production sync server.
package prototype

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sync"
)

const maxBody = 1 << 20

type Operation struct {
	ID         string `json:"id"`
	FileID     string `json:"file_id"`
	Base       uint64 `json:"base"`
	Ciphertext []byte `json:"ciphertext"`
	Nonce      []byte `json:"nonce"`
}

type Revision struct {
	Number    uint64    `json:"number"`
	Operation Operation `json:"operation"`
}

type receipt struct {
	digest   [32]byte
	revision Revision
}

func copyRevision(rev Revision) Revision {
	rev.Operation.Ciphertext = append([]byte(nil), rev.Operation.Ciphertext...)
	rev.Operation.Nonce = append([]byte(nil), rev.Operation.Nonce...)
	return rev
}

type Server struct {
	mu       sync.Mutex
	files    map[string]Revision
	receipts map[string]receipt
}

func New() *Server {
	return &Server{files: make(map[string]Revision), receipts: make(map[string]receipt)}
}

// Apply serializes updates and remembers their exact logical payload for retries.
func (s *Server) Apply(op Operation) (Revision, error) {
	if op.ID == "" || op.FileID == "" || len(op.Ciphertext) < 16 || len(op.Nonce) != 12 {
		return Revision{}, errors.New("invalid operation")
	}
	encoded, err := json.Marshal(op)
	if err != nil {
		return Revision{}, err
	}
	digest := sha256.Sum256(encoded)
	s.mu.Lock()
	defer s.mu.Unlock()
	if old, ok := s.receipts[op.ID]; ok {
		if old.digest != digest {
			return Revision{}, errors.New("operation id reused")
		}
		return copyRevision(old.revision), nil
	}
	current := s.files[op.FileID]
	if current.Number != op.Base {
		return Revision{}, errors.New("revision conflict")
	}
	// Copy caller-owned slices so subsequent mutations cannot alter committed state.
	op.Ciphertext = append([]byte(nil), op.Ciphertext...)
	op.Nonce = append([]byte(nil), op.Nonce...)
	rev := Revision{Number: current.Number + 1, Operation: op}
	s.files[op.FileID] = rev
	s.receipts[op.ID] = receipt{digest, rev}
	return copyRevision(rev), nil
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("POST /prototype/operations", func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, maxBody)
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()
		var op Operation
		if err := dec.Decode(&op); err != nil {
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		if err := dec.Decode(&struct{}{}); err != io.EOF {
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		rev, err := s.Apply(op)
		if err != nil {
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(rev)
	})
	mux.HandleFunc("GET /prototype/files/{id}", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		rev, ok := s.files[r.PathValue("id")]
		s.mu.Unlock()
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(rev)
	})
	return mux
}
