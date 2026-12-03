// DocSync on its own, against a scripted feed (what a host sends), to pin down how it handles
// updates and snapshots it can't (or mustn't) integrate.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Snapshot, SyncDone, Updates } from "../src/proto/tezca/v1/sync_pb";
import { ad, bytesEqual, identityFromSeed, newSpaceKey, randomBytes, seal, sigMsg, sign, type Identity } from "../src/core/crypto";
import { DocSync } from "../src/core/doc-sync";
import type { SpaceContext } from "../src/core/space";
import { MemoryStore } from "../src/core/store";

const SPACE = "space";
const DOC = "doc";

interface Fake {
	ctx: SpaceContext;
	keys: Map<number, Uint8Array>;
	trusted: Set<number>;
	writers: Identity[];
	sent: { case: string; value: unknown }[];
	subscribes(): number;
}

function fakeSpace(me: Identity): Fake {
	const keys = new Map<number, Uint8Array>();
	const trusted = new Set<number>();
	const writers: Identity[] = [me];
	const sent: { case: string; value: unknown }[] = [];
	let ref = 0;
	const ctx = {
		spaceId: SPACE,
		identity: me,
		conn: { status: "online", send: (m: { case: string; value: unknown }) => (sent.push(m), true) },
		store: new MemoryStore(),
		keyFor(e: number) {
			const k = keys.get(e);
			if (!k) throw new Error(`no key ${e}`);
			return k;
		},
		hasKey: (e: number) => keys.has(e),
		keyTrusted: (e: number) => trusted.has(e),
		currentEpoch: () => Math.max(-1, ...trusted),
		canWrite: () => true,
		isWriter: (pk: Uint8Array) => writers.some((w) => bytesEqual(w.signPk, pk)),
		allocRef: () => ++ref,
		noteSaved() {},
		notePending() {},
	} as unknown as SpaceContext;
	return { ctx, keys, trusted, writers, sent, subscribes: () => sent.filter((m) => m.case === "subscribe").length };
}

/** A Yjs update setting text to `s`, as a writer would push it. */
function update(author: Identity, key: Uint8Array, epoch: number, seq: number, text: string) {
	const d = new Y.Doc();
	d.getText("t").insert(0, text);
	const payload = seal(key, Y.encodeStateAsUpdate(d), ad.update(SPACE, DOC, epoch));
	return { seq: BigInt(seq), epoch, author: author.signPk, payload, sig: sign(author, sigMsg.update(SPACE, DOC, epoch, payload)) };
}

function updates(...us: ReturnType<typeof update>[]): Updates {
	return { spaceId: SPACE, docId: DOC, updates: us } as unknown as Updates;
}

function syncDone(latest: number): SyncDone {
	return { spaceId: SPACE, docId: DOC, latestSeq: BigInt(latest), updatesSinceSnapshot: 0, bytesSinceSnapshot: 0n, snapshotCreatedAt: 0n } as unknown as SyncDone;
}

export function snapshot(author: Identity, key: Uint8Array, epoch: number, baseSeq: number, text: string): Snapshot {
	const d = new Y.Doc();
	d.getText("t").insert(0, text);
	const payload = seal(key, Y.encodeStateAsUpdate(d), ad.snapshot(SPACE, DOC, epoch));
	return { spaceId: SPACE, docId: DOC, baseSeq: BigInt(baseSeq), epoch, author: author.signPk, payload, sig: sign(author, sigMsg.snapshot(SPACE, DOC, BigInt(baseSeq), epoch, payload)) } as unknown as Snapshot;
}

describe("DocSync waiting for a key", () => {
	it("doesn't resync while it waits for a key, and fetches again once keys change", async () => {
		const me = identityFromSeed(randomBytes(32));
		const f = fakeSpace(me);
		const k0 = newSpaceKey();
		const k1 = newSpaceKey();
		f.keys.set(0, k0);
		f.trusted.add(0);
		const doc = new DocSync(f.ctx, DOC);
		doc.connect();
		expect(f.subscribes()).toBe(1);

		doc.handleUpdates(updates(update(me, k0, 0, 1, "a"), update(me, k1, 1, 2, "b")));
		expect(doc.lastSeq).toBe(1n); // stopped before the update it has no key for
		doc.handleSyncDone(syncDone(2));
		// Live updates keep coming while it waits; none of them trigger a resync.
		doc.handleUpdates(updates(update(me, k1, 1, 3, "c")));
		doc.handleSyncDone(syncDone(3));
		expect(f.subscribes()).toBe(1);
		expect(doc.lastSeq).toBe(1n);

		// The key arrives: fetch again from where it stopped, once.
		f.keys.set(1, k1);
		f.trusted.add(1);
		doc.keysChanged();
		expect(f.subscribes()).toBe(2);
		expect((f.sent.filter((m) => m.case === "subscribe").at(-1)!.value as { sinceSeq: bigint }).sinceSeq).toBe(1n);
		doc.handleUpdates(updates(update(me, k1, 1, 2, "b"), update(me, k1, 1, 3, "c")));
		doc.handleSyncDone(syncDone(3));
		expect(doc.lastSeq).toBe(3n);
		expect(doc.isSynced).toBe(true);
		doc.keysChanged(); // nothing to wait for any more: no further resync
		expect(f.subscribes()).toBe(2);
		await doc.close();
	});
});
