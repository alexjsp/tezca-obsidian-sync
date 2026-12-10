package store

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func open(t *testing.T) *Store {
	t.Helper()
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func pk(b byte) []byte { return bytes.Repeat([]byte{b}, 32) }

const sp = "AAAAAAAAAAAAAAAAAAAAAA"

func TestInitAndClaim(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	id, claimed, code, err := s.Init(ctx, "")
	if err != nil || claimed || code == "" || id == "" {
		t.Fatalf("init: %v %v %q %q", err, claimed, code, id)
	}
	// Preset code overrides while unclaimed; server id is stable.
	id2, _, code2, err := s.Init(ctx, "preset")
	if err != nil || id2 != id || code2 != "preset" {
		t.Fatalf("re-init: %v %q %q", err, id2, code2)
	}
	if err := s.Claim(ctx, "wrong", pk(1), pk(2), 1); !errors.Is(err, ErrBadCode) {
		t.Fatalf("wrong code: %v", err)
	}
	if err := s.Claim(ctx, "preset", pk(1), pk(2), 1); err != nil {
		t.Fatal(err)
	}
	if err := s.Claim(ctx, "preset", pk(3), pk(4), 1); !errors.Is(err, ErrClaimed) {
		t.Fatalf("second claim: %v", err)
	}
	if _, err := s.ClaimCode(ctx); !errors.Is(err, ErrClaimed) {
		t.Fatalf("claim code after claim: %v", err)
	}
	u, err := s.GetUser(ctx, pk(1))
	if err != nil || u.Role != HostAdmin || !bytes.Equal(u.BoxPk, pk(2)) {
		t.Fatalf("user: %+v %v", u, err)
	}
	if _, err := s.GetUser(ctx, pk(9)); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown user: %v", err)
	}
	s.Close()

	// Reopen: persisted, still claimed, no new claim code.
	s, err = Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	id3, claimed, code, err := s.Init(ctx, "preset")
	if err != nil || id3 != id || !claimed || code != "" {
		t.Fatalf("reopen: %v %q %v %q", err, id3, claimed, code)
	}
}

func TestInvites(t *testing.T) {
	ctx := context.Background()
	s := open(t)
	tok, err := s.CreateInvite(ctx, HostMember, pk(1), 100, 200)
	if err != nil {
		t.Fatal(err)
	}
	if role, err := s.Redeem(ctx, tok, pk(5), pk(6), 150); err != nil || role != HostMember {
		t.Fatalf("redeem: %v %v", role, err)
	}
	if role, err := s.Redeem(ctx, tok, pk(5), pk(6), 999); err != nil || role != HostMember {
		t.Fatalf("idempotent redeem: %v %v", role, err)
	}
	if _, err := s.Redeem(ctx, tok, pk(7), pk(8), 150); !errors.Is(err, ErrRedeemed) {
		t.Fatalf("other key: %v", err)
	}
	if _, err := s.Redeem(ctx, "nope", pk(7), pk(8), 150); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown token: %v", err)
	}
	tok2, _ := s.CreateInvite(ctx, HostGuest, pk(1), 100, 200)
	if _, err := s.Redeem(ctx, tok2, pk(7), pk(8), 200); !errors.Is(err, ErrExpired) {
		t.Fatalf("expired: %v", err)
	}
	invs, err := s.ListInvites(ctx)
	if err != nil || len(invs) != 2 {
		t.Fatalf("list: %v %v", invs, err)
	}
}

func TestPairings(t *testing.T) {
	ctx := context.Background()
	s := open(t)
	id, err := s.CreatePairing(ctx, pk(1), []byte("ct"), 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	ct, err := s.TakePairing(ctx, id, 50)
	if err != nil || string(ct) != "ct" {
		t.Fatalf("take: %q %v", ct, err)
	}
	if _, err := s.TakePairing(ctx, id, 50); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second take: %v", err)
	}
	id2, _ := s.CreatePairing(ctx, pk(1), []byte("ct"), 0, 100)
	if _, err := s.TakePairing(ctx, id2, 100); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expired take: %v", err)
	}
	s.CreatePairing(ctx, pk(1), []byte("ct"), 0, 100)
	if err := s.PruneExpired(ctx, 100); err != nil {
		t.Fatal(err)
	}
}

func TestPairingCap(t *testing.T) {
	ctx := context.Background()
	s := open(t)
	var ids []string
	for i := 0; i < MaxPairingsPerUser; i++ {
		id, err := s.CreatePairing(ctx, pk(1), []byte("ct"), 10, 100)
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	if _, err := s.CreatePairing(ctx, pk(1), []byte("ct"), 10, 100); !errors.Is(err, ErrQuota) {
		t.Fatalf("over cap: %v", err)
	}
	if _, err := s.CreatePairing(ctx, pk(2), []byte("ct"), 10, 100); err != nil {
		t.Fatalf("another user: %v", err)
	}
	// Taking one frees a slot.
	if _, err := s.TakePairing(ctx, ids[0], 20); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreatePairing(ctx, pk(1), []byte("ct"), 20, 100); err != nil {
		t.Fatalf("after take: %v", err)
	}
	// Expired ones don't count.
	if _, err := s.CreatePairing(ctx, pk(1), []byte("ct"), 100, 200); err != nil {
		t.Fatalf("after expiry: %v", err)
	}
}

func TestUserBytesQuota(t *testing.T) {
	ctx := context.Background()
	s := open(t)
	sp := "space1"
	if err := s.CreateSpace(ctx, sp, KindProfile, pk(1), []byte("w"), nil, 1); err != nil {
		t.Fatal(err)
	}
	if err := s.AddMember(ctx, sp, pk(2), SpaceEditor, []byte("w2")); err != nil {
		t.Fatal(err)
	}
	const quota = 100
	if _, err := s.AppendUpdate(ctx, sp, "d", Update{Author: pk(1), Payload: make([]byte, 60), Sig: []byte("s")}, quota); err != nil {
		t.Fatal(err)
	}
	if _, err := s.AppendUpdate(ctx, sp, "d", Update{Author: pk(1), Payload: make([]byte, 50), Sig: []byte("s")}, quota); !errors.Is(err, ErrQuota) {
		t.Fatalf("update over quota: %v", err)
	}
	if d, _ := s.GetDoc(ctx, sp, "d"); d.LatestSeq != 1 {
		t.Fatalf("rejected update was stored: %+v", d)
	}
	if _, err := s.AppendUpdate(ctx, sp, "d", Update{Author: pk(2), Payload: make([]byte, 50), Sig: []byte("s")}, quota); err != nil {
		t.Fatalf("other author: %v", err)
	}
	if _, err := s.PutSnapshot(ctx, sp, "d", Snapshot{BaseSeq: 2, Author: pk(1), Payload: make([]byte, 41), Sig: []byte("s")}, 1, quota); !errors.Is(err, ErrQuota) {
		t.Fatalf("snapshot over quota: %v", err)
	}
	if _, err := s.PutSnapshot(ctx, sp, "d", Snapshot{BaseSeq: 2, Author: pk(1), Payload: make([]byte, 40), Sig: []byte("s")}, 1, quota); err != nil {
		t.Fatalf("snapshot at quota: %v", err)
	}
	if _, err := s.PutBlob(ctx, sp, "b", Blob{Size: 1, CreatedBy: pk(1), CreatedAt: 1}, quota); !errors.Is(err, ErrQuota) {
		t.Fatalf("blob over quota: %v", err)
	}
	if n, err := s.UserBytes(ctx, pk(1)); err != nil || n != 100 {
		t.Fatalf("UserBytes = %d, %v", n, err)
	}
	// No quota: always stored.
	if _, err := s.AppendUpdate(ctx, sp, "d", Update{Author: pk(1), Payload: make([]byte, 50), Sig: []byte("s")}, 0); err != nil {
		t.Fatal(err)
	}
}

func TestSpacesAndDocs(t *testing.T) {
	ctx := context.Background()
	s := open(t)
	s.Init(ctx, "c")
	s.Claim(ctx, "c", pk(1), pk(2), 1)
	if err := s.CreateSpace(ctx, sp, 1, pk(1), []byte("wrapped"), []byte("meta"), 1); err != nil {
		t.Fatal(err)
	}
	if err := s.CreateSpace(ctx, sp, 1, pk(1), []byte("wrapped"), nil, 1); !errors.Is(err, ErrConflict) {
		t.Fatalf("dup space: %v", err)
	}
	spaces, err := s.ListSpaces(ctx, pk(1))
	if err != nil || len(spaces) != 1 {
		t.Fatalf("list: %v %v", spaces, err)
	}
	got := spaces[0]
	if got.Role != SpaceOwner || got.Epoch != 0 || len(got.Keys) != 1 || string(got.Keys[0].Wrapped) != "wrapped" ||
		len(got.Members) != 1 || !bytes.Equal(got.Members[0].BoxPk, pk(2)) || string(got.Meta) != "meta" {
		t.Fatalf("space: %+v", got)
	}
	if role, epoch, err := s.Membership(ctx, sp, pk(1)); err != nil || role != SpaceOwner || epoch != 0 {
		t.Fatalf("membership: %v %v %v", role, epoch, err)
	}
	if _, _, err := s.Membership(ctx, sp, pk(9)); !errors.Is(err, ErrNotFound) {
		t.Fatalf("non-member: %v", err)
	}

	// Empty doc.
	d, err := s.GetDoc(ctx, sp, "index")
	if err != nil || d.LatestSeq != 0 {
		t.Fatalf("empty doc: %+v %v", d, err)
	}
	for i := 1; i <= 10; i++ {
		d, err := s.AppendUpdate(ctx, sp, "index", Update{Epoch: 0, Author: pk(1), Payload: make([]byte, 10), Sig: []byte("s")}, 0)
		if err != nil || d.LatestSeq != uint64(i) || d.UpdatesSinceSnapshot != uint32(i) || d.BytesSinceSnapshot != uint64(10*i) {
			t.Fatalf("append %d: %+v %v", i, d, err)
		}
	}
	if _, err := s.AppendUpdate(ctx, sp, "index", Update{Epoch: 1, Author: pk(1), Payload: []byte{1}, Sig: []byte("s")}, 0); !errors.Is(err, ErrEpochStale) {
		t.Fatalf("stale epoch: %v", err)
	}
	var batches [][]uint64
	err = s.StreamUpdates(ctx, sp, "index", 2, 3, 1<<20, func(b []Update) error {
		var seqs []uint64
		for _, u := range b {
			seqs = append(seqs, u.Seq)
		}
		batches = append(batches, seqs)
		return nil
	})
	if err != nil || !reflect.DeepEqual(batches, [][]uint64{{3, 4, 5}, {6, 7, 8}, {9, 10}}) {
		t.Fatalf("stream: %v %v", batches, err)
	}
	batches = nil
	s.StreamUpdates(ctx, sp, "index", 0, 100, 25, func(b []Update) error {
		batches = append(batches, []uint64{uint64(len(b))})
		return nil
	})
	if !reflect.DeepEqual(batches, [][]uint64{{2}, {2}, {2}, {2}, {2}}) {
		t.Fatalf("byte batching: %v", batches)
	}

	// Snapshots.
	snap := func(base uint64) error {
		_, err := s.PutSnapshot(ctx, sp, "index", Snapshot{BaseSeq: base, Author: pk(1), Payload: []byte("snap"), Sig: []byte("s")}, 1, 0)
		return err
	}
	for _, bad := range []uint64{0, 11} {
		if err := snap(bad); !errors.Is(err, ErrConflict) {
			t.Fatalf("snapshot %d: %v", bad, err)
		}
	}
	if _, err := s.PutSnapshot(ctx, sp, "other", Snapshot{BaseSeq: 1, Author: pk(1)}, 1, 0); !errors.Is(err, ErrConflict) {
		t.Fatalf("snapshot of missing doc: %v", err)
	}
	if err := snap(4); err != nil {
		t.Fatal(err)
	}
	if err := snap(4); !errors.Is(err, ErrConflict) {
		t.Fatalf("same base: %v", err)
	}
	d, _ = s.GetDoc(ctx, sp, "index")
	if d.SnapshotSeq != 4 || d.LatestSeq != 10 || d.UpdatesSinceSnapshot != 6 || d.BytesSinceSnapshot != 60 {
		t.Fatalf("after snapshot: %+v", d)
	}
	// The update log is kept for the history window (point-in-time restore), with arrival times.
	var first uint64
	var created int64
	s.StreamUpdates(ctx, sp, "index", 0, 100, 1<<20, func(b []Update) error { first, created = b[0].Seq, b[0].CreatedAt; return nil })
	if first != 1 || created == 0 {
		t.Fatalf("log kept: first remaining seq %d, created %d", first, created)
	}
	var ranged []uint64
	s.UpdateRange(ctx, sp, "index", 2, 4, 100, 1<<20, func(b []Update) error {
		for _, u := range b {
			ranged = append(ranged, u.Seq)
		}
		return nil
	})
	if !reflect.DeepEqual(ranged, []uint64{3, 4}) {
		t.Fatalf("range: %v", ranged)
	}
	for _, b := range []uint64{6, 8, 10} {
		if err := snap(b); err != nil {
			t.Fatal(err)
		}
	}
	// All created at the same instant: retention keeps only the newest (TestRetention covers more).
	seqs, _ := s.SnapshotSeqs(ctx, sp, "index")
	if !reflect.DeepEqual(seqs, []uint64{10}) {
		t.Fatalf("retained snapshots: %v", seqs)
	}
	sn, err := s.LatestSnapshot(ctx, sp, "index")
	if err != nil || sn.BaseSeq != 10 {
		t.Fatalf("latest snapshot: %+v %v", sn, err)
	}
	heads, err := s.DocHeads(ctx, sp)
	if err != nil || len(heads) != 1 || heads[0].LatestSeq != 10 || heads[0].SnapshotSeq != 10 || heads[0].UpdatesSinceSnapshot != 0 {
		t.Fatalf("heads: %+v %v", heads, err)
	}
	// Past the history window, updates covered by the newest snapshot are dropped.
	later := time.Now().Add(31 * 24 * time.Hour).UnixMilli()
	if _, err := s.AppendUpdate(ctx, sp, "index", Update{Author: pk(1), Payload: []byte("u"), Sig: []byte("s")}, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := s.PutSnapshot(ctx, sp, "index", Snapshot{BaseSeq: 11, Author: pk(1), Payload: []byte("snap"), Sig: []byte("s")}, later, 0); err != nil {
		t.Fatal(err)
	}
	left := 0
	s.StreamUpdates(ctx, sp, "index", 0, 100, 1<<20, func(b []Update) error { left += len(b); return nil })
	if left != 0 {
		t.Fatalf("old covered updates kept: %d", left)
	}

	// Members.
	if err := s.AddMember(ctx, sp, pk(3), SpaceViewer, []byte("w3")); err != nil {
		t.Fatal(err)
	}
	if role, _, err := s.Membership(ctx, sp, pk(3)); err != nil || role != SpaceViewer {
		t.Fatalf("viewer: %v %v", role, err)
	}
}

// Updates and snapshots are stored only for an OWNER or EDITOR, checked as they're written.
func TestWritesNeedWriteRole(t *testing.T) {
	ctx := context.Background()
	s := open(t)
	if err := s.CreateSpace(ctx, sp, KindShare, pk(1), []byte("w"), nil, 1); err != nil {
		t.Fatal(err)
	}
	if err := s.AddMember(ctx, sp, pk(2), SpaceEditor, []byte("w2")); err != nil {
		t.Fatal(err)
	}
	if err := s.AddMember(ctx, sp, pk(3), SpaceViewer, []byte("w3")); err != nil {
		t.Fatal(err)
	}
	update := func(author []byte) error {
		_, err := s.AppendUpdate(ctx, sp, "d", Update{Author: author, Payload: []byte("u"), Sig: []byte("s")}, 0)
		return err
	}
	snapshot := func(author []byte, base uint64) error {
		_, err := s.PutSnapshot(ctx, sp, "d", Snapshot{BaseSeq: base, Author: author, Payload: []byte("snap"), Sig: []byte("s")}, 1, 0)
		return err
	}
	for i, who := range [][]byte{pk(1), pk(2)} {
		if err := update(who); err != nil {
			t.Fatalf("update by writer %d: %v", i, err)
		}
		if err := snapshot(who, uint64(i+1)); err != nil {
			t.Fatalf("snapshot by writer %d: %v", i, err)
		}
	}
	if err := update(pk(1)); err != nil {
		t.Fatal(err)
	}
	for _, who := range [][]byte{pk(3), pk(9)} { // a viewer, a non-member
		if err := update(who); !errors.Is(err, ErrForbidden) {
			t.Fatalf("update by %x: %v", who[0], err)
		}
		if err := snapshot(who, 3); !errors.Is(err, ErrForbidden) {
			t.Fatalf("snapshot by %x: %v", who[0], err)
		}
	}
	if d, _ := s.GetDoc(ctx, sp, "d"); d.LatestSeq != 3 || d.SnapshotSeq != 2 {
		t.Fatalf("refused writes were stored: %+v", d)
	}
}

func TestValidID(t *testing.T) {
	for _, ok := range []string{"index", sp, "a-b_c"} {
		if !ValidID(ok) {
			t.Errorf("%q should be valid", ok)
		}
	}
	for _, bad := range []string{"", "a/b", "a b", string(make([]byte, 65))} {
		if ValidID(bad) {
			t.Errorf("%q should be invalid", bad)
		}
	}
}

// TestUpgradeFromV4 opens a database written by a v4 server: the remaining migrations run, the
// update log's arrival times are backfilled, and its rows still read back.
func TestUpgradeFromV4(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sql.Open("sqlite", dsn(filepath.Join(dir, "tezca.db"), false))
	if err != nil {
		t.Fatal(err)
	}
	for i, m := range migrations[:4] {
		if _, err := db.Exec(m); err != nil {
			t.Fatalf("migration %d: %v", i+1, err)
		}
	}
	for _, q := range []string{
		`PRAGMA user_version = 4`,
		`INSERT INTO users(sign_pk, box_pk, role, created_at) VALUES(x'01', x'02', 1, 1000)`,
		`INSERT INTO spaces(space_id, kind, epoch, meta, meta_epoch, created_by, created_at) VALUES('` + sp + `', 0, 0, NULL, 0, x'01', 1000)`,
		`INSERT INTO members(space_id, sign_pk, role) VALUES('` + sp + `', x'01', 0)`,
		`INSERT INTO docs(space_id, doc_id, latest_seq, snapshot_seq, updates_since_snapshot, bytes_since_snapshot) VALUES('` + sp + `', 'd', 3, 1, 2, 4)`,
		`INSERT INTO updates(space_id, doc_id, seq, epoch, author, payload, sig) VALUES('` + sp + `', 'd', 2, 0, x'01', x'aa', x'bb'), ('` + sp + `', 'd', 3, 0, x'01', x'cc', x'dd')`,
		`INSERT INTO snapshots(space_id, doc_id, base_seq, epoch, author, payload, sig, created_at) VALUES('` + sp + `', 'd', 1, 0, x'01', x'eeee', x'ff', 5000)`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	db.Close()

	before := time.Now().UnixMilli() / 1000 * 1000
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	var v int
	if err := s.r.QueryRow(`PRAGMA user_version`).Scan(&v); err != nil || v != len(migrations) {
		t.Fatalf("user_version %d (%v), want %d", v, err, len(migrations))
	}
	if u, err := s.GetUser(ctx, []byte{1}); err != nil || !bytes.Equal(u.BoxPk, []byte{2}) || u.CreatedAt != 1000 {
		t.Fatalf("user after upgrade: %v %+v", err, u)
	}
	if space, err := s.GetSpace(ctx, sp, []byte{1}); err != nil || space.Role != 0 || len(space.Members) != 1 {
		t.Fatalf("space after upgrade: %v %+v", err, space)
	}
	var got []Update
	err = s.UpdateRange(ctx, sp, "d", 0, 100, 100, 1<<20, func(b []Update) error {
		got = append(got, b...)
		return nil
	})
	if err != nil || len(got) != 2 || got[0].Seq != 2 || got[1].Seq != 3 || !bytes.Equal(got[1].Payload, []byte{0xcc}) {
		t.Fatalf("updates after upgrade: %v %+v", err, got)
	}
	for _, u := range got {
		if u.CreatedAt < before || u.CreatedAt > time.Now().UnixMilli() {
			t.Fatalf("update %d created_at %d not backfilled to the upgrade time", u.Seq, u.CreatedAt)
		}
	}
	vs, err := s.ListVersions(ctx, sp, "d")
	if err != nil || !reflect.DeepEqual(vs, []Version{{BaseSeq: 1, CreatedAt: 5000, Author: []byte{1}, Size: 2, Epoch: 0}}) {
		t.Fatalf("versions after upgrade: %v %+v", err, vs)
	}
}
