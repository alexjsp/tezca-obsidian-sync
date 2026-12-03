package api

import "sync"

// DefaultReplayCap bounds the signatures the replay cache remembers at once.
const DefaultReplayCap = 100_000

type replayKey [96]byte // pk ‖ sig

// replayCache remembers the HTTP signatures seen within the allowed clock skew, so a captured
// signed request can't be sent again. An entry can be forgotten once its timestamp is outside
// the skew window, because parseAuth refuses it from then on anyway.
//
// Entries are also indexed by the second they expire, so a sweep only touches expired entries.
type replayCache struct {
	mu        sync.Mutex
	cap       int
	seen      map[replayKey]int64   // → last unix second at which ts is still accepted
	byExp     map[int64][]replayKey // expiry second → keys recorded with it
	lastSweep int64
}

func newReplayCache(capacity int) *replayCache {
	if capacity <= 0 {
		capacity = DefaultReplayCap
	}
	return &replayCache{cap: capacity, seen: map[replayKey]int64{}, byExp: map[int64][]replayKey{}}
}

// firstUse records (pk, sig) and reports whether it hadn't been seen yet. ts is the signed
// timestamp, now the current unix time. full reports that it couldn't be recorded because the
// cache is at capacity (the request must be refused; it can be retried later).
func (c *replayCache) firstUse(pk, sig []byte, ts, now int64) (fresh, full bool) {
	var k replayKey
	copy(k[:32], pk)
	copy(k[32:], sig)
	c.mu.Lock()
	defer c.mu.Unlock()
	if now != c.lastSweep {
		c.sweep(now)
	}
	if exp, ok := c.seen[k]; ok && exp >= now {
		return false, false
	}
	if len(c.seen) >= c.cap {
		return false, true
	}
	exp := ts + MaxSkew
	c.seen[k] = exp
	c.byExp[exp] = append(c.byExp[exp], k)
	return true, false
}

// sweep forgets entries that expired before now. Caller holds mu.
func (c *replayCache) sweep(now int64) {
	for exp, keys := range c.byExp {
		if exp >= now {
			continue
		}
		for _, k := range keys {
			if c.seen[k] == exp {
				delete(c.seen, k)
			}
		}
		delete(c.byExp, exp)
	}
	c.lastSweep = now
}

func (c *replayCache) len() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.seen)
}
