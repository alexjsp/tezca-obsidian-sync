// DocSync on its own, against a scripted feed (what a host sends), to pin down how it handles
// updates and snapshots it can't (or mustn't) integrate.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Ack, Snapshot, SyncDone, Updates } from "../src/proto/tezca/v1/sync_pb";
import { ad, bytesEqual, identityFromSeed, newSpaceKey, open, randomBytes, seal, sigMsg, sign, type Identity } from "../src/core/crypto";
import { DocSync, limits } from "../src/core/doc-sync";
import type { SpaceContext } from "../src/core/space";
import { MemoryStore } from "../src/core/store";

const SPACE = "space";
const DOC = "doc";

interface Fake {
	ctx: SpaceContext;
	keys: Map<number, Uint8Array>;
	trusted: Set<number>;
	writers: Identity[];
	/** What the space says about writes under older epochs (SpaceSync.epochAllowed). */
	allowed: (epoch: number, seq: bigint) => "ok" | "reject" | "wait";
	sent: { case: string; value: unknown }[];
	subscribes(): number;
}

function fakeSpace(me: Identity): Fake {
	const keys = new Map<number, Uint8Array>();
	const trusted = new Set<number>();
	const writers: Identity[] = [me];
	const sent: { case: string; value: unknown }[] = [];
	let ref = 0;
	const f = { allowed: (_e: number, _s: bigint): "ok" | "reject" | "wait" => "ok" };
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
		epochAllowed: (_d: string, e: number, s: bigint) => f.allowed(e, s),
		epochBehind: () => false,
		canWrite: () => true,
		writesHeld: () => false,
		isWriter: (pk: Uint8Array) => writers.some((w) => bytesEqual(w.signPk, pk)),
		allocRef: () => ++ref,
		noteSaved() {},
		notePending() {},
	} as unknown as SpaceContext;
	return Object.assign(f, { ctx, keys, trusted, writers, sent, subscribes: () => sent.filter((m) => m.case === "subscribe").length });
}

function text(doc: DocSync): string {
	return [...doc.ydoc.getMap("m").keys()].sort().join("");
}

/** A Yjs update adding `text` to the doc, as a writer would push it. */
function update(author: Identity, key: Uint8Array, epoch: number, seq: number, text: string) {
	const d = new Y.Doc();
	d.getMap("m").set(text, 1);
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
	d.getMap("m").set(text, 1);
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
		expect(text(doc)).toBe("abc");
		doc.keysChanged(); // nothing to wait for any more: no further resync
		expect(f.subscribes()).toBe(2);
		await doc.close();
	});
});

describe("DocSync and older keys", () => {
	/** Epoch 1 became trusted when this doc stood at seq 2 on the server. */
	const cutAt2 = (epoch: number, seq: bigint) => (epoch < 1 && seq > 2n ? "reject" : "ok") as "ok" | "reject";

	it("loads history under an older key, but not what was written under it after the newer key took over", async () => {
		const me = identityFromSeed(randomBytes(32));
		const f = fakeSpace(me);
		const k0 = newSpaceKey();
		const k1 = newSpaceKey();
		f.keys.set(0, k0).set(1, k1);
		f.trusted.add(0).add(1);
		f.allowed = cutAt2;
		const doc = new DocSync(f.ctx, DOC);
		doc.connect();
		doc.handleUpdates(updates(update(me, k0, 0, 1, "a"), update(me, k0, 0, 2, "b"), update(me, k0, 0, 3, "x"), update(me, k1, 1, 4, "c")));
		doc.handleSyncDone(syncDone(4));
		expect(text(doc)).toBe("abc");
		expect(doc.lastSeq).toBe(4n);
		expect(doc.isSynced).toBe(true);
		await doc.close();
	});

	it("refuses a snapshot under an older key written after the newer key took over, without resyncing over and over", async () => {
		const me = identityFromSeed(randomBytes(32));
		const f = fakeSpace(me);
		const k0 = newSpaceKey();
		const k1 = newSpaceKey();
		f.keys.set(0, k0).set(1, k1);
		f.trusted.add(0).add(1);
		f.allowed = cutAt2;
		const doc = new DocSync(f.ctx, DOC);
		doc.connect();
		doc.handleUpdates(updates(update(me, k0, 0, 1, "a")));
		doc.handleSyncDone(syncDone(1));
		doc.handleSnapshot(snapshot(me, k0, 0, 5, "x"));
		doc.handleUpdates(updates(update(me, k1, 1, 6, "c")));
		doc.handleSyncDone(syncDone(6));
		expect(text(doc)).toBe("a");
		expect(doc.lastSeq).toBe(1n);
		expect(f.subscribes()).toBe(1);
		// A snapshot from before the change of key is fine.
		doc.connect();
		doc.handleSnapshot(snapshot(me, k0, 0, 2, "b"));
		expect(text(doc)).toBe("ab");
		expect(doc.lastSeq).toBe(2n);
		await doc.close();
	});

	it("waits (without resyncing) while the space hasn't yet recorded where docs stood", async () => {
		const me = identityFromSeed(randomBytes(32));
		const f = fakeSpace(me);
		const k0 = newSpaceKey();
		f.keys.set(0, k0);
		f.trusted.add(0).add(1);
		f.allowed = (e) => (e < 1 ? "wait" : "ok");
		const doc = new DocSync(f.ctx, DOC);
		doc.connect();
		doc.handleUpdates(updates(update(me, k0, 0, 1, "a")));
		doc.handleSyncDone(syncDone(1));
		expect(doc.lastSeq).toBe(0n);
		expect(f.subscribes()).toBe(1);
		f.allowed = () => "ok";
		doc.keysChanged();
		expect(f.subscribes()).toBe(2);
		doc.handleUpdates(updates(update(me, k0, 0, 1, "a")));
		doc.handleSyncDone(syncDone(1));
		expect(text(doc)).toBe("a");
		await doc.close();
	});
});

describe("DocSync unsent edits", () => {
	it("still has its unsent edit recorded when it was typed while the previous ack was being saved", async () => {
		const me = identityFromSeed(randomBytes(32));
		const f = fakeSpace(me);
		f.keys.set(0, newSpaceKey());
		f.trusted.add(0);
		// What the space keeps (as SpaceSync.notePending does): docs to reopen after a restart.
		let recorded = false;
		Object.assign(f.ctx, { notePending: (_d: string, p: boolean) => void (recorded = p) });
		const doc = new DocSync(f.ctx, DOC);
		doc.connect();
		doc.handleSyncDone(syncDone(0));

		doc.ydoc.getMap("m").set("a", 1);
		await Promise.resolve();
		const push = f.sent.find((m) => m.case === "pushUpdate")!.value as { ref: number };
		doc.handleAck({ spaceId: SPACE, docId: DOC, ref: push.ref, seq: 1n } as unknown as Ack);
		doc.ydoc.getMap("m").set("b", 1); // typed while the ack's save is in flight
		await new Promise((r) => setTimeout(r, 0));
		expect(doc.hasPending).toBe(true);
		expect(recorded).toBe(true);
		await doc.close();
	});
});

describe("doc persistence", () => {
	it("writes the doc to the store only when something changed", async () => {
		const me = identityFromSeed(randomBytes(32));
		const f = fakeSpace(me);
		const k0 = newSpaceKey();
		f.keys.set(0, k0);
		f.trusted.add(0);
		const store = f.ctx.store as MemoryStore;
		let writes = 0;
		const put = store.putDoc.bind(store);
		store.putDoc = (k, r) => (writes++, put(k, r));

		const doc = new DocSync(f.ctx, DOC);
		await doc.save();
		expect(writes).toBe(0); // nothing to keep yet
		doc.connect();
		doc.handleUpdates(updates(update(me, k0, 0, 1, "a")));
		await doc.save();
		expect(writes).toBe(1);
		await doc.save();
		expect(writes).toBe(1);

		// A local edit, then its ack (which saves straight away).
		doc.ydoc.getMap("m").set("b", true);
		await doc.save();
		expect(writes).toBe(2);
		await new Promise((r) => queueMicrotask(() => r(null)));
		const push = f.sent.filter((m) => m.case === "pushUpdate").at(-1)!.value as { ref: number };
		doc.handleAck({ ref: push.ref, seq: 2n } as Ack);
		await new Promise((r) => setTimeout(r, 400)); // past any scheduled save
		expect(writes).toBe(3);
		await doc.close();
		expect(writes).toBe(3);

		// Loading what was stored and closing again writes nothing.
		const again = new DocSync(f.ctx, DOC);
		await again.load();
		expect(text(again)).toBe("ab");
		expect(again.lastSeq).toBe(2n);
		await again.close();
		expect(writes).toBe(3);
	});
});

describe("DocSync pushes", () => {
	it("sends a long offline session's edits, now and after a restart, in pushes the host accepts", async () => {
		const was = limits.maxUpdateBytes;
		limits.maxUpdateBytes = 8 * 1024;
		try {
			const me = identityFromSeed(randomBytes(32));
			const f = fakeSpace(me);
			const k0 = newSpaceKey();
			f.keys.set(0, k0);
			f.trusted.add(0);
			const pushed = () => f.sent.filter((m) => m.case === "pushUpdate").map((m) => m.value as { payload: Uint8Array });
			const replay = () => {
				const d = new Y.Doc();
				for (const p of pushed()) Y.applyUpdate(d, open(k0, p.payload, ad.update(SPACE, DOC, 0)));
				return d.getText("t").toString();
			};
			const want = Array.from({ length: 10 }, (_, i) => `${i}`.repeat(3000)).join("");

			// Offline: ten edits of ~3 KiB each, ~30 KiB in all.
			const doc = new DocSync(f.ctx, DOC);
			for (let i = 0; i < 10; i++) doc.ydoc.getText("t").insert(i * 3000, `${i}`.repeat(3000));
			await doc.save();
			doc.connect();
			expect(pushed().length).toBeGreaterThan(1);
			for (const p of pushed()) expect(p.payload.length).toBeLessThanOrEqual(limits.maxUpdateBytes);
			expect(replay()).toBe(want);
			await doc.close();

			// The same backlog, loaded from what was saved.
			f.sent.length = 0;
			const again = new DocSync(f.ctx, DOC);
			await again.load();
			again.connect();
			expect(pushed().length).toBeGreaterThan(1);
			for (const p of pushed()) expect(p.payload.length).toBeLessThanOrEqual(limits.maxUpdateBytes);
			expect(replay()).toBe(want);
			await again.close();
		} finally {
			limits.maxUpdateBytes = was;
		}
	});
});
