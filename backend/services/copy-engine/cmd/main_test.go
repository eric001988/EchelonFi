package main

import (
	"testing"
	"time"
)

func TestIsConfigDigestMismatch(t *testing.T) {
	if isConfigDigestMismatch("", "abc") {
		t.Fatal("empty expected digest should not trigger mismatch")
	}
	if isConfigDigestMismatch("sha256:abc", "sha256:abc") {
		t.Fatal("matching digests should not trigger mismatch")
	}
	if !isConfigDigestMismatch("sha256:abc", "sha256:def") {
		t.Fatal("different digests must trigger mismatch")
	}
	if !isConfigDigestMismatch("sha256:abc", "") {
		t.Fatal("missing actual digest when expected is set must trigger mismatch")
	}
}

func TestTTLSecsCeil(t *testing.T) {
	cases := []struct {
		in   time.Duration
		want int32
	}{
		{0, 1},
		{100 * time.Millisecond, 1},
		{1500 * time.Millisecond, 2},
		{5 * time.Second, 5},
	}
	for _, tc := range cases {
		if got := ttlSecsCeil(tc.in); got != tc.want {
			t.Errorf("ttlSecsCeil(%s) = %d, want %d", tc.in, got, tc.want)
		}
	}
}
