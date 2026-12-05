package store

import (
	"context"
	"errors"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"jasync/server/migrations"
)

func TestCancellationAndDelayedSubmissionAreSerialized(t *testing.T) {
	url := os.Getenv("JASYNC_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err = migrations.Apply(ctx, pool); err != nil {
		t.Fatal(err)
	}
	v, d := "a1000000-0000-4000-8000-000000000001", "a2000000-0000-4000-8000-000000000001"
	token := make([]byte, 32)
	token[0] = 41
	s := Store{DB: pool}
	if err = s.Bootstrap(ctx, v, d, token); err != nil {
		t.Fatal(err)
	}
	op := Operation{VaultID: v, DeviceID: d, ID: "a3000000-0000-4000-8000-000000000001", FileID: "a4000000-0000-4000-8000-000000000001", Kind: "put", ProtocolVersion: 1, Nonce: make([]byte, 12), Ciphertext: make([]byte, 16)}
	start := make(chan struct{})
	applied, cancelled := make(chan error, 1), make(chan error, 1)
	go func() { <-start; _, err := s.Apply(ctx, op); applied <- err }()
	go func() { <-start; cancelled <- s.CancelOperation(ctx, v, d, op.ID) }()
	close(start)
	a, c := <-applied, <-cancelled
	switch {
	case a == nil && errors.Is(c, ErrConflict):
		if _, err := s.Apply(ctx, op); err != nil {
			t.Fatalf("committed operation must remain retryable: %v", err)
		}
	case errors.Is(a, ErrCancelled) && c == nil:
		if err := s.CancelOperation(ctx, v, d, op.ID); err != nil {
			t.Fatalf("cancellation retry: %v", err)
		}
		if _, err := s.Apply(ctx, op); !errors.Is(err, ErrCancelled) {
			t.Fatalf("cancelled operation was accepted: %v", err)
		}
	default:
		t.Fatalf("invalid race outcome apply=%v cancel=%v", a, c)
	}
	// Exercise both orderings deterministically as well as the concurrent race.
	late := op
	late.ID = "a3000000-0000-4000-8000-000000000002"
	late.FileID = "a4000000-0000-4000-8000-000000000002"
	if err := s.CancelOperation(ctx, v, d, late.ID); err != nil {
		t.Fatalf("cancel before submission: %v", err)
	}
	if _, err := s.Apply(ctx, late); !errors.Is(err, ErrCancelled) {
		t.Fatalf("delayed submission must remain cancelled: %v", err)
	}
	committed := op
	committed.ID = "a3000000-0000-4000-8000-000000000003"
	committed.FileID = "a4000000-0000-4000-8000-000000000003"
	first, err := s.Apply(ctx, committed)
	if err != nil {
		t.Fatalf("commit before cancellation: %v", err)
	}
	if err := s.CancelOperation(ctx, v, d, committed.ID); !errors.Is(err, ErrConflict) {
		t.Fatalf("committed operation must not be cancelled: %v", err)
	}
	if retried, err := s.Apply(ctx, committed); err != nil || retried != first {
		t.Fatalf("committed operation retry: %d %v", retried, err)
	}
}
