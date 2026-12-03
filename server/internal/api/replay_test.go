package api

import (
	"bytes"
	"testing"
)

func TestReplayCache(t *testing.T) {
	c := newReplayCache(0)
	pk := bytes.Repeat([]byte{1}, 32)
	sig := func(b byte) []byte { return bytes.Repeat([]byte{b}, 64) }
	const now = 1_000_000
	first := func(pk, sig []byte, ts, now int64) bool {
		t.Helper()
		fresh, full := c.firstUse(pk, sig, ts, now)
		if full {
			t.Fatal("cache full")
		}
		return fresh
	}

	if !first(pk, sig(1), now, now) {
		t.Fatal("first use refused")
	}
	if first(pk, sig(1), now, now+10) {
		t.Fatal("replay accepted")
	}
	if !first(pk, sig(2), now, now+10) {
		t.Fatal("another signature refused")
	}
	if !first(bytes.Repeat([]byte{2}, 32), sig(1), now, now+10) {
		t.Fatal("same signature bytes under another key refused")
	}
	// Still refused at the edge of the skew window.
	if first(pk, sig(1), now, now+MaxSkew) {
		t.Fatal("replay accepted at the window's edge")
	}
	// Entries whose timestamps have left the window are swept.
	first(pk, sig(3), now+2*MaxSkew, now+2*MaxSkew)
	if n := c.len(); n != 1 {
		t.Fatalf("%d entries after sweep, want 1", n)
	}
	if n := len(c.byExp); n != 1 {
		t.Fatalf("%d expiry buckets after sweep, want 1", n)
	}
}

// A full cache refuses new signatures (still recognising replays) until entries expire.
func TestReplayCacheCap(t *testing.T) {
	c := newReplayCache(2)
	pk := bytes.Repeat([]byte{1}, 32)
	sig := func(b byte) []byte { return bytes.Repeat([]byte{b}, 64) }
	const now = 1_000_000
	c.firstUse(pk, sig(1), now, now)
	c.firstUse(pk, sig(2), now+5, now)
	if fresh, full := c.firstUse(pk, sig(3), now, now); fresh || !full {
		t.Fatalf("over capacity: fresh=%v full=%v", fresh, full)
	}
	if fresh, full := c.firstUse(pk, sig(1), now, now); fresh || full {
		t.Fatalf("replay while full: fresh=%v full=%v", fresh, full)
	}
	// Once the first entry expires there's room again.
	if fresh, full := c.firstUse(pk, sig(3), now+MaxSkew+1, now+MaxSkew+1); !fresh || full {
		t.Fatalf("after expiry: fresh=%v full=%v", fresh, full)
	}
	if n := c.len(); n != 2 {
		t.Fatalf("%d entries, want 2", n)
	}
}
