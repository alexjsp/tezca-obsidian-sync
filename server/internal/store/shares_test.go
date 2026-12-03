package store

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
)

// TestMigrateFromV2 opens a database created by the M2 schema (with a space in it) and checks it
// upgrades in place, keeps its data, and supports share invites. The v3 migration is idempotent,
// so a database that already has the share tables at user_version 2 upgrades too.
func TestMigrateFromV2(t *testing.T) {
	for _, preexisting := range []bool{false, true} {
		ctx := context.Background()
		dir := t.TempDir()
		db, err := sql.Open("sqlite", "file:"+filepath.Join(dir, "tezca.db"))
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range migrations[:2] {
			if _, err := db.Exec(m); err != nil {
				t.Fatal(err)
			}
		}
		if preexisting {
			if _, err := db.Exec(migrations[2]); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := db.Exec(`PRAGMA user_version = 2`); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO users VALUES(?, ?, 1, 1), (?, ?, 2, 1)`, pk(1), pk(11), pk(2), pk(12)); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO spaces VALUES(?, 2, 0, x'6d', 0, ?, 1)`, sp, pk(1)); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO members VALUES(?, ?, 1)`, sp, pk(1)); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO space_keys VALUES(?, 0, ?, x'01')`, sp, pk(1)); err != nil {
			t.Fatal(err)
		}
		db.Close()

		s, err := Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		var v int
		s.r.QueryRow(`PRAGMA user_version`).Scan(&v)
		if v != len(migrations) || v != 6 {
			t.Fatalf("user_version %d", v)
		}
		if got, err := s.GetSpace(ctx, sp, pk(1)); err != nil || got.Role != SpaceOwner || len(got.Keys) != 1 {
			t.Fatalf("space after migration: %+v %v", got, err)
		}
		tok, err := s.CreateShareInvite(ctx, sp, pk(1), SpaceEditor, []SpaceKey{{Epoch: 0, Wrapped: []byte("k")}}, 10, 100)
		if err != nil {
			t.Fatal(err)
		}
		res, joined, err := s.RedeemShareInvite(ctx, tok, pk(2), nil, 20)
		if err != nil || !joined || res.Role != SpaceEditor || res.Kind != 2 || len(res.Keys) != 1 {
			t.Fatalf("redeem: %+v %v %v", res, joined, err)
		}
		s.Close()

		// Reopening is a no-op.
		s, err = Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		if _, _, err := s.RedeemShareInvite(ctx, tok, pk(3), nil, 20); !errors.Is(err, ErrRedeemed) {
			t.Fatalf("after reopen: %v", err)
		}
		s.Close()
	}
}

// An invite only works while its creator owns the space: demoting or removing an owner revokes
// their unredeemed invites, and a redeem re-checks the creator in any case.
func TestShareInviteFollowsCreator(t *testing.T) {
	ctx := context.Background()
	s := open(t)
	addUsers(t, s, HostMember, pk(1), pk(2), pk(5))
	if err := s.CreateSpace(ctx, sp, KindShare, pk(1), []byte("k"), nil, 1); err != nil {
		t.Fatal(err)
	}
	keys := []SpaceKey{{Epoch: 0, Wrapped: []byte("k")}}
	invite := func(by []byte) string {
		t.Helper()
		tok, err := s.CreateShareInvite(ctx, sp, by, SpaceEditor, keys, 10, 100)
		if err != nil {
			t.Fatal(err)
		}
		return tok
	}
	makeOwner := func(who []byte) {
		t.Helper()
		if _, _, err := s.RedeemShareInvite(ctx, invite(pk(1)), who, nil, 20); err != nil {
			t.Fatal(err)
		}
		if err := s.SetMemberRole(ctx, sp, pk(1), who, SpaceOwner); err != nil {
			t.Fatal(err)
		}
	}
	makeOwner(pk(2))

	// Demoted: their invites stop working; the other owner's don't.
	demoted, kept := invite(pk(2)), invite(pk(1))
	if err := s.SetMemberRole(ctx, sp, pk(1), pk(2), SpaceEditor); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.RedeemShareInvite(ctx, demoted, pk(3), nil, 20); !errors.Is(err, ErrExpired) {
		t.Fatalf("demoted owner's invite: %v", err)
	}
	if _, _, err := s.RedeemShareInvite(ctx, kept, pk(3), nil, 20); err != nil {
		t.Fatalf("remaining owner's invite: %v", err)
	}

	// Removed: the same.
	if err := s.SetMemberRole(ctx, sp, pk(1), pk(2), SpaceOwner); err != nil {
		t.Fatal(err)
	}
	removed := invite(pk(2))
	if err := s.RemoveMember(ctx, sp, pk(1), pk(2)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.RedeemShareInvite(ctx, removed, pk(4), nil, 20); !errors.Is(err, ErrExpired) {
		t.Fatalf("removed owner's invite: %v", err)
	}
	invs, err := s.ListShareInvites(ctx, sp)
	if err != nil {
		t.Fatal(err)
	}
	for _, i := range invs {
		if i.Token == demoted || i.Token == removed {
			t.Fatalf("revoked invite still listed: %+v", i)
		}
	}

	// An invite whose creator lost ownership without the revocation (e.g. one from an older
	// version) is refused at redeem time.
	makeOwner(pk(5))
	stale := invite(pk(5))
	if _, err := s.w.Exec(`UPDATE members SET role = ? WHERE space_id = ? AND sign_pk = ?`, SpaceViewer, sp, pk(5)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.RedeemShareInvite(ctx, stale, pk(6), nil, 20); !errors.Is(err, ErrExpired) {
		t.Fatalf("stale invite: %v", err)
	}
	if _, _, err := s.Membership(ctx, sp, pk(6)); !errors.Is(err, ErrNotFound) {
		t.Fatalf("stale invite added a member: %v", err)
	}
}

func addUsers(t *testing.T, s *Store, role int, pks ...[]byte) {
	t.Helper()
	for _, p := range pks {
		if _, err := s.w.Exec(`INSERT INTO users(sign_pk, box_pk, role, created_at) VALUES(?, ?, ?, 1)`, p, p, role); err != nil {
			t.Fatal(err)
		}
	}
}

// Only SHARE spaces take invites, only invites from host members are redeemable, and a space's
// key can be rotated up to MaxEpoch.
func TestShareInviteLimits(t *testing.T) {
	ctx := context.Background()
	s := open(t)
	addUsers(t, s, HostMember, pk(1))
	addUsers(t, s, HostGuest, pk(2))
	keys := []SpaceKey{{Epoch: 0, Wrapped: []byte("k")}}
	const profile = "BBBBBBBBBBBBBBBBBBBBBB"
	if err := s.CreateSpace(ctx, profile, KindProfile, pk(1), []byte("k"), nil, 1); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateShareInvite(ctx, profile, pk(1), SpaceViewer, keys, 10, 100); !errors.Is(err, ErrNotShare) {
		t.Fatalf("invite to a profile space: %v", err)
	}

	if err := s.CreateSpace(ctx, sp, KindShare, pk(1), []byte("k"), nil, 1); err != nil {
		t.Fatal(err)
	}
	if err := s.AddMember(ctx, sp, pk(2), SpaceOwner, []byte("w")); err != nil {
		t.Fatal(err)
	}
	// Invites that the API no longer creates (from a guest, or to a non-share) are refused.
	byGuest, err := s.CreateShareInvite(ctx, sp, pk(2), SpaceViewer, keys, 10, 100)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.RedeemShareInvite(ctx, byGuest, pk(3), pk(13), 20); !errors.Is(err, ErrExpired) {
		t.Fatalf("guest's invite: %v", err)
	}
	legacy, err := s.CreateShareInvite(ctx, sp, pk(1), SpaceViewer, keys, 10, 100)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.w.Exec(`UPDATE spaces SET kind = ? WHERE space_id = ?`, KindProfile, sp); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.RedeemShareInvite(ctx, legacy, pk(3), pk(13), 20); !errors.Is(err, ErrExpired) {
		t.Fatalf("invite to a non-share: %v", err)
	}
	if _, err := s.GetUser(ctx, pk(3)); !errors.Is(err, ErrNotFound) {
		t.Fatalf("refused redeem created a guest: %v", err)
	}

	// Rotation stops at MaxEpoch.
	if _, err := s.w.Exec(`UPDATE spaces SET epoch = ? WHERE space_id = ?`, MaxEpoch-1, profile); err != nil {
		t.Fatal(err)
	}
	rot := []MemberKey{{SignPk: pk(1), Wrapped: []byte("k")}}
	if err := s.RotateKey(ctx, profile, pk(1), MaxEpoch, rot); err != nil {
		t.Fatalf("rotate to MaxEpoch: %v", err)
	}
	if err := s.RotateKey(ctx, profile, pk(1), MaxEpoch+1, rot); !errors.Is(err, ErrEpochLimit) {
		t.Fatalf("rotate past MaxEpoch: %v", err)
	}
}
