package main

import (
	"jasync/server/internal/store"
	"testing"
)

func TestQuotaConfiguration(t *testing.T) {
	for _, tc := range []struct {
		input string
		want  int64
		valid bool
	}{
		{"", store.DefaultQuotaBytes, true}, {"16", 16, true}, {"0", 0, false}, {"-1", 0, false}, {"01", 0, false}, {"9223372036854775808", 0, false},
	} {
		got, err := quotaBytes(tc.input)
		if (err == nil) != tc.valid || (tc.valid && got != tc.want) {
			t.Fatalf("quota %q: got %d, err %v", tc.input, got, err)
		}
	}
}
