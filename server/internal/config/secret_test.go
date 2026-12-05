package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSecretFileAndConflicts(t *testing.T) {
	t.Setenv("JASYNC_TEST_SECRET", "")
	t.Setenv("JASYNC_TEST_SECRET_FILE", "")
	if _, err := Secret("JASYNC_TEST_SECRET"); err == nil {
		t.Fatal("missing secret accepted")
	}
	path := filepath.Join(t.TempDir(), "secret")
	if err := os.WriteFile(path, []byte("synthetic\r\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("JASYNC_TEST_SECRET_FILE", path)
	if got, err := Secret("JASYNC_TEST_SECRET"); err != nil || got != "synthetic" {
		t.Fatalf("file: %q %v", got, err)
	}
	t.Setenv("JASYNC_TEST_SECRET", "another")
	if _, err := Secret("JASYNC_TEST_SECRET"); err == nil {
		t.Fatal("conflicting sources accepted")
	}
}
