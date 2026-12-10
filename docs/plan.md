# Tezca Obsidian Sync — build plan

This is the build log and design record, kept as written at each step, so parts of it are out of date. The [README](../README.md) describes how Tezca works now, and [protocol.md](protocol.md) is the current reference.

Agreed 2026-11-23. Background and prior art: [research.md](research.md).

## Goals
- Self-hosted (Docker) sync for Obsidian vaults that is **live** (keystroke-level) and easy to set up.
- **Shared folders** with true multiplayer (remote cursors, live text), with users on the same host or on other hosts.
- **Always-on end-to-end encryption.** The host never sees content, paths, or cursors.

## Decisions

### Core model
| Decision | Choice |
|---|---|
| Encryption | E2EE always on. The server is an opaque relay/store (secsync-style: encrypted snapshot + updates + ephemeral messages). Clients do compaction. |
| CRDT | Yjs. `y-codemirror.next` for the editor binding; `y-protocols/awareness` for presence (encrypted). |
| Data model | **Spaces + per-file docs.** Each space has an encrypted **index doc** (fileId → path, type, blob hash, tombstone) and one Y.Doc per file, loaded lazily. A space is the unit of ACL and key. |
| Vault mapping | A user's vault = private **root space** at `/` + N **shared spaces** mounted at folder paths. |

### Identity and keys
| Decision | Choice |
|---|---|
| Identity | Ed25519 signing + X25519 box keypair per user. A host account is keyed by public key. |
| Crypto | libsodium.js (plugin) / `x/crypto` + `nacl` (Go). XChaCha20-Poly1305 for content, sealed boxes to wrap space keys. |
| New devices | QR / `obsidian://` setup link from an existing device. The keypair is transferred encrypted via the host. |
| Recovery | A recovery key (`TZCA-…`, the identity seed in Base32 with a checksum), shown at first setup. (First built as a 24-word BIP-39 phrase, which is still accepted.) |
| Host access | The first person to claim a host is admin. The admin invites **members** (who get a personal vault + can create shares). **Guests** can access only the spaces they're invited to. |
| Hostless users | Allowed. A guest's encrypted profile doc (mount list, display name) lives on the first host that invited them, and pairing relays through it. The admin can cap guest storage. |

### Sharing
| Decision | Choice |
|---|---|
| Roles | owner / editor / viewer. The server enforces writes by checking signatures against the ACL. |
| Removal | The owner's client rotates the space key (new epoch) and writes a re-encrypted snapshot. Removed users keep what they already had. |
| Invites | Single-use, expiring links: `obsidian://tezca/join?host=…&space=…&invite=…#<secret>`. The secret unwraps a pre-wrapped space key → instant join. The server binds the invite to the redeemer's pubkey. Optional per-share "require approval". Pending invites can be listed and revoked. |
| Mounting | The recipient picks a mount path (default: top-level folder with the share's name). The mount table lives in their private space/profile, so all their devices agree. Moving the folder moves the mount. |
| Nesting | No nested spaces. Any private folder can be **converted** into a share (files migrate to the new space). A folder inside a share can't become its own share. |
| Cross-host | The client connects directly to each host it has spaces on. Space IDs are host-qualified (`host/spaceId`) so server-to-server mirroring can be added later. |

### Content
| Type | Handling |
|---|---|
| Markdown | Live `Y.Text` per file. |
| `.canvas` | Live CRDT (`Y.Map` nodes/edges) with a JSON ↔ CRDT bridge (M5). Until then, a blob. |
| Attachments, `.base`, `.excalidraw`, other | Encrypted, content-addressed whole-file blobs, LWW + local conflict copy. Size cap is configurable. |
| `.obsidian` | Private space only. Opt-in categories: core settings, appearance/themes/snippets, hotkeys, community plugin list + settings, plugin code. Always excluded: `workspace*.json`, our plugin's `data.json`/keys, BRAT's `data.json` (its list of beta plugins is per device), caches. LWW blobs. |
| Empty folders | Recorded in the index doc as folder entries (unlike YAOS). |

### History
- Periodic encrypted snapshots per doc double as compaction points and **versions**.
- Retention is host-configurable (default: hourly for 24 h, daily for 30 days).
- Plugin modal: per-file version list → diff → restore (restore is a new edit, not a rewind).

### Disk bridge / conflicts (YAOS contract, gaps designed out)
- Editor binding is authoritative for typing. Remote updates go CRDT → DiskMirror → disk, never socket → disk.
- External disk edits are **diff-applied** into `Y.Text`, never replace-all.
- Per-path serialized writes. Our own writes are suppressed by **content fingerprint**, not timers.
- Startup three-way reconcile on baseline (B) / disk (D) / CRDT (C) hashes. When ambiguous: preserve a local conflict sibling, then converge.
- A persisted **disk index** distinguishes "deleted while offline" from "never materialized" (fixes YAOS SYNC-01). The full three-way classifier always runs before editor-equality shortcuts (fixes SYNC-02).
- A locally modified file beats a remote delete. Unknown baselines preserve without reviving.
- Safety brake: block a reconcile pass that would overwrite >20 files and >25% of a space.
- Delete guards (after a phone sent deletes for its whole settings folder during a live scan, 3 Dec 2026):
  - Local deletes are collected for a moment (1 s without another, 3 s at most). A file back on disk by
    then wasn't deleted. More than 50 files at once, or more than 10 settings files, or more than 4 that
    are over half the settings files the device syncs, are held on that device until the person applies
    them or restores the files (the safety brake's two answers). The same measure brakes the startup
    reconcile. Confirmed deletes are marked `confirmed` in the index, so other devices don't ask again.
  - The same thresholds hold back deletes arriving from another device (whatever version it runs), counting
    those the other device recorded within a minute of each other. The person applies them or keeps their
    copies, which revives the entries so every device gets the files back.
  - A plugin's code (main.js, manifest.json, styles.css) is only deleted when the plugin is uninstalled
    (Obsidian's list of installed plugins, else community-plugins.json); otherwise it's written back.
  - A config-folder scan missing several files lists the folder again 1.5 s later; only files missing
    both times are reported deleted.

### Server and ops
| Decision | Choice |
|---|---|
| Language | Go. Single static binary, distroless image. |
| Storage | SQLite (WAL) for accounts, devices, spaces, ACLs, invites, update logs, snapshots. Blobs as content-addressed files on the volume. Pluggable blob store with an S3/MinIO/R2 backend. |
| TLS | Server speaks plain HTTP. `/deploy` provides compose recipes for Caddy (auto-TLS), Tailscale Serve, and Cloudflare Tunnel. |
| Setup | `docker compose up` → open the URL → claim page (create admin keypair or link an existing identity) → QR/setup link into the plugin. |

### Repo
```
/server   Go relay
/plugin   Obsidian plugin (TypeScript, esbuild)
/proto    protobuf schema (buf → Go + TS codegen)
/sim      headless multi-client simulator (Node)
/deploy   Dockerfile, compose recipes
/docs     research, plan, protocol, sync contract
```

### Testing
- Protocol/crypto unit tests in Go and TS with **shared golden vectors** (wrap/unwrap, frame encode, signature checks).
- **Headless multi-client simulator:** N clients with mock vault filesystems against a real server, running randomized edits, renames, deletes, disconnects, and offline periods. It asserts convergence and no data loss, and is seeded for reproducibility.
- No CI jobs for now.
- **Real-Obsidian e2e suite** (`e2e/`, `just e2e`, added 2026-11-24): sandboxed Obsidian instances (one in
  mobile emulation) driven through the plugin's real UI against a local server. Not run for every change;
  see `e2e/README.md`.

## Architecture sketch

### Crypto layout
- `user`: `sign_pk/sign_sk` (Ed25519) + `box_pk/box_sk` (X25519). The same identity is on all of a user's devices. Each device also has an ID and name for presence and audit.
- `space`: random 32-byte key per **epoch** `K[space, epoch]`. Each member gets `sealed_box(box_pk_member, K)` stored server-side in `space_keys`.
- Update payload: `XChaCha20-Poly1305(K[epoch], nonce, yjs_update, AD = spaceId‖docId‖epoch)`. The frame is signed by the author's `sign_sk` so the server can enforce the role and peers can verify the author (all editors share the symmetric key, so the signature is what proves who wrote it).
- Blobs: `id = BLAKE2b(K-derived MAC key, plaintext)` (keyed, so the host can't confirm guesses), encrypted in chunks (secretstream).
- Index doc entries hold paths/metadata, so paths are encrypted too. The server sees space/doc IDs, sizes, and timing only.

### Wire protocol (WebSocket, protobuf frames; HTTP for blobs/admin)
```
C→S Hello{sign_pk, device_id, client_version}
S→C Challenge{nonce, server_id}
C→S Auth{sig(nonce‖server_id)}
C→S Subscribe{space, doc, since_seq}            // many docs per socket
S→C Updates{space, doc, [ {seq, epoch, author, ciphertext, sig} ]}
S→C Snapshot{space, doc, base_seq, epoch, ciphertext}   // if since_seq < latest snapshot
C→S PushUpdate{space, doc, epoch, ciphertext, sig} → S→C Ack{seq}
C→S PutSnapshot{space, doc, base_seq, epoch, ciphertext, sig}
C↔S Awareness{space, doc, ciphertext}           // relayed, never stored
S→C Error{code: unauthorized|update_required|epoch_stale|…}
```
- The server assigns a monotonic `seq` per doc. Because it can't read Yjs state vectors, clients sync by `since_seq` instead of state-vector exchange.
- Compaction: when the update count/bytes since the last snapshot exceed a threshold, any writer client merges the updates, encrypts a snapshot at `base_seq`, and uploads it. The server prunes updates ≤ `base_seq` according to history retention.
- A receipt (YAOS-style) is the `Ack{seq}` after durable commit, so "saved to server" is honest.

### Server tables (SQLite)
`users(pk, role, display_hint)`, `devices`, `spaces(id, owner_pk, kind: root|share|profile, epoch)`, `members(space, pk, role)`, `space_keys(space, epoch, pk, wrapped)`, `invites(id, space, role, wrapped_key, expires, redeemed_by)`, `docs(space, doc, latest_seq)`, `updates(space, doc, seq, epoch, author, ct, sig)`, `snapshots(space, doc, base_seq, epoch, ct, created_at)`, `blobs(space, id, size, ref)`.

### Plugin modules
- `Identity`: keys, pairing, recovery kit, and secure local storage (stored in IndexedDB, *not* `data.json`).
- `HostConnection`: one per host. Handles auth, subscriptions, reconnect/backoff, and encrypting/decrypting frames.
- `SpaceManager`: the mount table (path → space), index docs, and routing of vault paths to spaces.
- `DocStore`: per-doc Y.Doc lifecycle, IndexedDB persistence, lazy load/unload, compaction.
- `EditorBinding`: `y-codemirror.next` + encrypted awareness. Shows cursor colours and names, plus "who's here" in the status bar.
- `DiskMirror` + `Reconciler`: the disk contract above.
- `BlobSync`: attachments and `.obsidian` categories.
- `HistoryView`, `ShareModal` (invite, members, roles, revoke), and settings/setup UI (QR scan/paste).

## Milestones
1. **M1: personal live sync.**
   - Go relay: auth, updates, snapshots, SQLite, Docker image, claim page.
   - Plugin: identity, pairing, recovery kit, root space, Markdown live sync, DiskMirror/Reconciler, encrypted awareness between your own devices.
   - Proto, golden vectors, simulator v1.
2. **M2: attachments + history.** Encrypted blob store (fs + S3), BlobSync, snapshot retention, history modal, and diff/restore.
3. **M3: same-host shares.** Spaces/mounts, convert folder → share, roles and server enforcement, invites, multiplayer cursors and presence UI, key rotation on removal.
4. **M4: cross-host + guests.** Multi-host connections, guest profiles on the inviting host, host-qualified IDs, guest storage caps.
5. **M5: extras.** Live Canvas CRDT bridge, `.obsidian` category sync.

## Open details to settle during build (not blockers)
- Exact compaction thresholds and retention defaults. Memory policy for unloading idle docs on mobile.
- Recovery kit format (BIP39 words vs a printed key file). Settled: a `TZCA-…` recovery key.
- Cross-space moves (into or out of a share) as copy + tombstone, with a UX warning.
- Name, plugin ID, and licence.

## Progress

### M1: personal live sync (built 2026-11-23)
- **Server** (`/server`): Go relay. Claim/landing pages, signed-HTTP API (claim, invites, redeem, pairings), WebSocket session with challenge auth, per-doc seq ordering, doc-heads feed, snapshots + pruning, awareness relay, SQLite (WAL). Tests: golden vectors, store, end-to-end WS ordering/error paths (`go test -race ./...`).
- **Plugin** (`/plugin`):
  - `core/`: crypto (libsodium), HostConnection, DocSync (encrypted seq-ordered Yjs sync, pending queue, client-side compaction, encrypted awareness), SpaceSync (keys, index doc, lazy doc loading, pending-doc flush across restarts), DiskMirror (startup three-way reconcile, live event import, CAS disk writes, verify sweep, collision resolution, conflict copies, safety brake).
  - `obsidian/`: vault adapter, CM6 editor binding with remote cursors (remote edits excluded from undo history), setup flows (claim / invite / pairing QR / recovery phrase), settings, status bar.
- **Simulator** (`/sim`): N clients against the real server with randomised create/append/insert/rename/delete, network drops and offline restarts. Asserts convergence, disk == CRDT, and no lost content.

Disk-contract details found and fixed with the simulator (each is now a test or a sim invariant):
- Disk writes are compare-and-swap. A user edit that lands between our read and our write is never overwritten.
- Local events resolve files by what we last materialized at that path (baseline), not by the index. During path collisions these can differ.
- A local file at a path whose index entry was never materialized on this device is a *different* file. It gets its own entry, and collision renames separate the two.
- Docs with unacknowledged local updates are persisted and flushed after restart, even when the startup fast path skips them.
- Moved entries are processed before others in both startup reconcile and the live sweep, so old paths are vacated first.
- Baselines record the doc seq, so the startup fast path can't skip a doc whose remote changes never reached disk.

Since verified in real use: desktop and iPhone (via BRAT), and the Docker image on Unraid (`just deploy-unraid`).

Incidents found in real use (both fixed, both now tests):
- 0.1.0: opening a note could start two editor binds that cancelled each other forever, freezing the window.
- 0.1.1: Obsidian points a view at a newly opened file before loading its text. Binding in that gap merged the
  previous note's text into the new note. Binding now never uses editor text as input; it waits until the editor
  shows the file's disk or synced text. `plugin/scripts/recover-doc.ts` rebuilds a doc from the server log.

### M2: attachments and history (built 2026-11-23)
- **Blobs:** every non-Markdown file is a `blob` index entry. Content is encrypted whole-file under a keyed content
  address (dedup, idempotent upload). The entry records the current version and up to 20 earlier ones.
  Server: `PUT/GET/HEAD /api/spaces/{space}/blobs/{id}` with streamed signature and size checks; filesystem or
  S3 store; `TEZCA_MAX_BLOB_MB` (default 100).
- **Blob conflicts:** the last recorded version wins everywhere; a local version that lost (edited concurrently,
  or recorded concurrently and absent from the winner's history) is kept as a local-only conflict copy.
  Transfers run outside the mirror queue (4 at a time) and retry after failures or reconnecting.
- **History:** retained snapshots are versions (latest; hourly for 24 h; daily for 30 days). Devices take a
  version snapshot after local edits, once the note has been quiet for 30 s and the last snapshot is over an hour
  old. `ListVersions`/`GetVersion` on the wire; a modal with diff/restore for notes and preview/restore for
  attachments (command and file menu); "Recently deleted" restores tombstoned files.
- **Simulator:** attachment create/modify/rename/delete; asserts disk equals the index for attachments and that
  no attachment version written by one device ever disappears from every disk and every history.

Found by the simulator during M2: an unsynced local edit was left behind (untracked) when a remote rename
arrived. The file now follows the rename when it is exactly this entry's upload in progress; otherwise (the
edit raced the rename) it is imported as a file of its own. A looser first fix (move it whenever no other entry
claims the old path) let a collision loser take over a deleted winner's file, which the simulator also caught.

Also found by longer simulator runs (250 steps; both reproduce on 0.1.2): a local edit racing a remote delete
created a duplicate entry, and the collision re-check then left the original note missing from that device's
disk. Fixed. After the fixes: attachment seeds 12000–12035 all pass; notes-only 13000–13035 pass 35/36.

Open question (seed 13007, notes-only, timing-dependent, ~1 in 4 reruns): a note ends up deleted everywhere
although the simulator didn't attribute a delete to its content. Most likely an offline device deleting a
stale copy after other devices' edits had already synced (edits only protect a file while they are unsynced),
possibly misattributed by the simulator. The text stays in the doc and "Recently deleted" restores it.
Decision (2026-11-23): the delete stands; edits only protect a file while they are unsynced. Recovery is via
"Recently deleted".

Verified in real use (0.2.0): Mac uploaded 295 attachments (50 MB) to the Unraid host; iPhone downloaded them.

Not done in M2:
- Blob garbage collection. The server keeps every blob; the host can't see which ones the encrypted index still
  references, so GC has to be client-driven (an owner device lists live references, the server deletes the rest
  after a grace period).
- Large-file streaming. Blobs are encrypted whole in memory, fine at the 100 MB default cap.
- Versions of attachments are kept only in the index (last 20), not on a time schedule.

### M3: shared folders on one host (built 2026-11-23)
- **Model:** a share is its own space mounted at a vault folder. The mount table lives in the user's root
  space index (`mounts`), so all their devices mount the same shares at the same paths. The engine runs one
  mirror per mounted space over one connection; the root mirror skips mounted folders.
- **Converting a folder:** one root-index transaction adds the mount and tombstones the folder's root
  entries (other devices only drop baselines for paths that are now inside a mount, never delete files).
  The share's mirror then imports what's on disk. A share mounted for the first time on a device waits
  for the share's index from the host before reconciling, so files already on disk aren't duplicated.
- **Invites:** single-use links (`do=share`) carrying a secret that unwraps pre-wrapped keys for every
  epoch; the joiner re-wraps them for their own box key so their other devices get them; they choose the
  mount folder. Invitees must already have an account on the host (guests are M4).
- **Roles:** owner/editor/viewer, enforced by the server on every write. Viewers' editors are read-only;
  local changes in a view-only share are reverted (edits kept as local conflict copies, new files kept
  local-only).
- **Removal:** owner removes, then rotates the key (new epoch wrapped for every remaining member); the
  server ends the removed member's subscriptions and pushes `SpaceChanged`. Pending updates under the old
  epoch are re-sent under the new key. Removed members (and members who leave) keep their copy as private
  files.
- **Mount folder:** moving it moves the mount on all the user's devices (each device moves its folder on
  disk before remounting). Deleting it, even while Obsidian is closed, unmounts the share for that user
  and never deletes the share's files for others.
- **Presence:** members write their display name and colour into the share (`members` map); cursors and
  the status-bar avatars use them.
- **Moves across a share's edge** are copy + delete (by design), with a notice.
- **Tests:** `plugin/test/real/` runs engines against the real Go server (sharing, viewers, removal with
  key rotation, leaving, deleting and moving mounts). Simulator `--shares`: two users, a shared folder,
  convergence per user and across users for the share.

Found by tests/simulator during M3: moving a mount on another device would have read every file as
deleted (fixed by moving the folder on disk first); a mount folder deleted while closed would have
deleted the share's files for everyone (now unmounts); a second device of a new member could mount
before its key arrived and crash on push (now waits; pushes never throw for a missing key); push refs
were numbered per space, so errors on a shared connection could be claimed by the wrong space.

Not done in M3:
- Signed membership: the host could still lie about the member list to an owner rotating keys (it can't
  read content, but it could get a key wrapped for an extra member). Owners see the member list before
  removing; a signed membership log is future work.
- Invites need an existing host account; cross-host shares and guests are M4.
- "Require approval" for invites.

Found by the simulator after M3 was first committed: the root space's tombstone for a converted folder let its
dead-folder cleanup delete the (momentarily empty) mount folder, which unmounted the share on all the owner's
devices; and a first mount compared disk against a share doc that hadn't downloaded yet (fixed: sync first).

### M4: cross-host shares and guests (built 2026-11-24)
- **Guests:** redeeming a share invite on a host where you have no account makes you a GUEST there (the
  redeem is body-signed; the account is created inside the redeem transaction only when the invite is
  valid). Guests can only create one PROFILE space; `TEZCA_GUEST_QUOTA_MB` caps their attachment uploads.
- **Multiple hosts:** the engine keeps one link (connection, API, blob client, limits) per host. A mount
  records the host of a share that lives elsewhere, so all of a user's devices connect to it. Joining
  redeems before connecting (a connection opened first would be refused and not retried).
- **Hostless users:** someone without Tezca set up who opens an invite joins that host as a guest; a
  profile space there holds their mount table and nothing else (their own notes never sync). Pairing goes
  through that host.
- **Tests:** two-server tests for a user with their own host joining a share on another host (both of
  their devices mount it, private files stay on their host) and for a hostless guest joining, editing and
  pairing a second device. Server e2e tests cover guest redeem errors, profile limits, quota and roles.

Not done in M4: moving a hostless guest onto a host of their own later (they'd re-join their shares from the new host).

### M5: live Canvas and settings sync (built 2026-11-24)
- **Live Canvas:** new `.canvas` files are doc-backed entries (`kind: "canvas"`). A Y.Doc holds nodes and edges
  as maps of fields (card text as `Y.Text`) plus their order; the file is written in Obsidian's own format.
  A local save applies only what changed since the last synced version, so concurrent changes from other
  devices survive; text cards merge three-way. Invalid (half-written) canvas files aren't imported until they
  parse. The mirror now goes through a per-kind content model (Markdown: text diff + three-way merge).
  Canvases already synced as attachments (from 0.2.x) stay attachments.
- **Settings sync:** per device, opt in to core settings, appearance (themes, snippets), hotkeys, community
  plugin list + settings, and plugin code. Config files sync as attachments in the private space only;
  workspace layout and Tezca's own folder never sync. The Obsidian adapter reaches `.obsidian` through the
  raw adapter and watches it with raw events plus a 30 s scan; changes from other devices prompt a reload.
- **Simulator:** canvas create / add card / move card with a lost-card check.

Found by the simulator during M4/M5: a verify that ran before a queued local delete or move found the file
missing and wrote it back, leaving it untracked once the delete was handled (existed since M1); now
skipped for paths with a pending delete/move.

Also found in the final simulator runs: a rename made while sync was starting (before the startup
reconcile) was read as "deleted while closed" plus a new file, detaching the note from other devices'
concurrent edits (existed since M1; events made before the reconcile are now applied first); and an edit
that raced a remote rename is now kept as "name (edited on <device>)" instead of at the old path.

Renames made while sync wasn't running (in a file manager while Obsidian was closed, or whose event arrived
as the plugin stopped) used to become a delete plus a new file. The startup reconcile now recognises them:
a tracked file missing from its path plus an untracked file that is clearly the same one (identical bytes
for attachments; for notes, most of the last-synced text still present and a unique best match).

Not done in M5: a canvas open in Obsidian picks up remote changes when Obsidian reloads the file from disk
(no live canvas editor binding like Markdown's); converting existing attachment-kind canvases to live ones.

## Status after M5 (2026-11-24)

Tests (at the time): 67 plugin tests (mock host, real Go server, two real servers), Go tests with `-race`. Final simulator
batch (250 steps, 4 clients, attachments and canvases): shared-folder mode 29/30, single-user 19/20. Every
failure investigated during M2–M5 was a real bug and is fixed with a test, except two that didn't reproduce
on rerun (each ≤ 1 in 4 on its seed):
- seed 61008 (single-user): edits stranded in a note an offline device deleted, where the simulator couldn't
  attribute the delete to that note's content. Either the device deleted a different file at that path and
  the delete mapped onto this note, or a simulator attribution gap. The edits remain in the note's history.
- seed 60012 (shared folder): one device kept files whose entries were deleted everywhere else (its share
  mirror didn't apply those remote deletes).
Next steps there: rerun those seeds with `TEZCA_TRACE`-style logging (the approach used throughout) until they
reproduce.

At this point the server for M3–M5 wasn't deployed and no plugin release had been made since 0.2.0.
Releases have resumed since (0.5.0 by 2026-12-03).

## E2E suite in real Obsidian (2026-11-24)

`e2e/` drives real Obsidian 1.15 (wdio-obsidian-service, one instance per device, phones in mobile
emulation) through setup, sync, shares, guests, cross-host, history, Canvas and settings sync (see
`e2e/README.md`), plus 1 skipped known issue. Bugs it found, all fixed (with unit/real-server tests where the logic allows):
- A file deleted on disk just before sync started (another app, or Obsidian's file list lagging) made the
  read throw, and the whole engine failed to start.
- A folder renamed on one device left the empty old folder on the others; after a restart that folder was
  even imported and synced back.
- Rejoining a shared folder you'd left unmounted it straight away (the old mount's state read as "folder
  deleted while closed").
- A viewer's open note accepted Obsidian reloading it after an outside change, pushing that text into the
  doc locally, and the mirror skipped restoring open files. Also: role changes didn't reach a note that was
  already open until it was reopened.
- Settings sync never picked up changes made while Obsidian was running: the engine's and the mirrors'
  config scans shared one "seen" table, and the engine's scan (which ignores config) consumed the changes.

Then, extending it to every remaining feature (plugin sync, setup paths, edge cases, more sharing), these
were found and fixed:
- The safety brake told the user to run "Force full reconcile", which didn't exist, and left the devices out
  of step. Added it, plus "Restore files missing from this device" for the other answer.
- Someone opening a note saw others' cursors only after up to ~15s (awareness renewal); a new client in a
  note now gets an immediate reply.
- A viewer's name never appeared in the member list (profiles live in the shared folder, which viewers
  can't write), and a promoted viewer's didn't either until they renamed themselves. Profiles are rewritten
  when access changes; unnamed viewers are labelled as such rather than "hasn't opened the share yet".
- A guest whose storage quota was full had uploads retried forever without being told. Now a notice.
Known limitation kept: view-only members are listed by key, not name.

Known issue: **Canvas views and remote changes.** Two people typing in the *same* card at the same time loses
one side's typing about half the time (different cards are fine). An open Canvas view keeps its changes for
~2s before saving (and saves from its own state, which `save()` alone doesn't refresh), while Tezca syncs
canvases through the file. A remote write can land first, and the view then reloads over its unsaved edit.
Flushing the view before writing didn't reliably help (and risks writing a stale view over a remote change).
The fix is to treat an open Canvas like an open Markdown editor: apply remote changes through the view
(`canvas.importData`/per-node updates) and take local changes from the view's data, not the file. Test:
`E2E_KNOWN_ISSUES=1 just e2e canvas`.

Decision (2026-11-24): if a host admin removes the only owner of a shared folder, the folder keeps
working for its members but nobody can manage it (roles, invites, key rotation). Accepted: letting
the server or a member take ownership would need devices to trust an owner nobody they trust
vouched for, which is the hole the key-commitment scheme closes.
