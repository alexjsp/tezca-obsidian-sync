// Key trust (key-trust.ts) in SpaceSync, against the mock host: which keys a device will encrypt with.
import { afterEach, describe, expect, it } from "vitest";
import { HostConnection } from "../src/core/connection";
import * as Y from "yjs";
import { SpaceKind, SpaceRole } from "../src/proto/tezca/v1/sync_pb";
import { ad, b64u, identityFromSeed, newSpaceKey, randomBytes, seal, sigMsg, sign, unwrapKey, wrapKey, type Identity } from "../src/core/crypto";
import { makeCommitment } from "../src/core/key-trust";
import { createSpace, listSpaces, waitOnline } from "../src/core/setup";
import { SpaceSync } from "../src/core/space";
import { MemoryStore } from "../src/core/store";
import { eventually, setupHost } from "./helpers";
import type { MockHost } from "./mock-host";

const open: { conn: HostConnection; space: SpaceSync }[] = [];
afterEach(async () => {
	for (const o of open.splice(0)) {
		await o.space.stop();
		o.conn.stop();
	}
});

/** A device opening the space (fresh store unless given). */
export async function openSpace(host: MockHost, id: Identity, spaceId: string, store = new MemoryStore()): Promise<SpaceSync> {
	const conn = new HostConnection({ host: "http://mock", identity: id, deviceId: "dev", clientVersion: "test", WebSocketImpl: host.WebSocket });
	conn.start();
	await waitOnline(conn);
	const info = (await listSpaces(conn)).find((s) => s.spaceId === spaceId)!;
	const space = new SpaceSync(conn, store, id, info);
	await space.start();
	open.push({ conn, space });
	return space;
}

/** The host hands this user a key it chose for a new epoch (as a malicious host could). */
export function injectKey(host: MockHost, spaceId: string, epoch: number): Uint8Array {
	const s = host.spaces.get(spaceId)!;
	const evil = newSpaceKey();
	for (const m of s.members.values()) m.wrapped.set(epoch, wrapKey(evil, m.boxPk));
	s.epoch = Math.max(s.epoch, epoch);
	return evil;
}

describe("key trust on first open", () => {
	it("trusts no key until the index has synced with the server", async () => {
		const { host, id, spaceId } = await setupHost();
		host.latency = 30;
		const space = await openSpace(host, id, spaceId);
		expect(space.currentEpoch()).toBe(-1);
		expect(space.canEncrypt(0)).toBe(false);
		await space.index.whenSynced();
		// A space from before commitments (none yet): the key it holds is trusted, then committed.
		await eventually(() => space.canEncrypt(0), 2000, "key trusted after sync");
		await eventually(() => space.index.ydoc.getMap("keys").has("0") && !space.index.hasPending, 2000, "committed");
	});

	it("a newly paired device trusts only committed keys, not one the host adds", async () => {
		const { host, id, spaceId } = await setupHost();
		const first = await openSpace(host, id, spaceId);
		await eventually(() => first.index.ydoc.getMap("keys").has("0") && !first.index.hasPending, 3000, "first device committed its key");
		injectKey(host, spaceId, 1);
		const second = await openSpace(host, id, spaceId);
		await second.index.whenSynced();
		await eventually(() => second.canEncrypt(0), 2000, "committed key trusted");
		expect(second.canEncrypt(1)).toBe(false);
		expect(second.currentEpoch()).toBe(0);
		// And it stays that way after a restart.
		const store = new MemoryStore();
		const third = await openSpace(host, id, spaceId, store);
		await third.index.whenSynced();
		await eventually(() => third.canEncrypt(0), 2000, "trusted");
		await third.stop();
		const again = await openSpace(host, id, spaceId, store);
		expect(again.canEncrypt(1)).toBe(false);
	});

	it("trusts on first use only the keys it holds, not the epoch the host claims", async () => {
		const { host, id, spaceId } = await setupHost();
		host.spaces.get(spaceId)!.epoch = 3; // claims epoch 3, but hands over only epoch 0's key
		const space = await openSpace(host, id, spaceId);
		await space.index.whenSynced();
		await eventually(() => space.canEncrypt(0), 2000, "held key trusted");
		injectKey(host, spaceId, 3);
		await space.refreshInfo();
		expect(space.hasKey(3)).toBe(true);
		expect(space.canEncrypt(3)).toBe(false);
	});
});

/** A rotation to `epoch` made by this device (as SyncEngine.rotateKey does), on the mock host. */
async function rotate(host: MockHost, space: SpaceSync, epoch: number): Promise<Uint8Array> {
	const key = newSpaceKey();
	const s = host.spaces.get(space.spaceId)!;
	for (const m of s.members.values()) m.wrapped.set(epoch, wrapKey(key, m.boxPk));
	s.epoch = epoch;
	await space.trustOwnKey(epoch, key);
	await space.refreshInfo();
	return key;
}

describe("key epochs never go backwards", () => {
	it("keeps encrypting with the newest trusted key when the host reports an older epoch", async () => {
		const { host, id, spaceId } = await setupHost();
		const store = new MemoryStore();
		const space = await openSpace(host, id, spaceId, store);
		await eventually(() => space.canEncrypt(0), 3000, "trusted");
		await rotate(host, space, 1);
		expect(space.currentEpoch()).toBe(1);
		// The host goes back to epoch 0 and stops handing over epoch 1's key.
		const s = host.spaces.get(spaceId)!;
		s.epoch = 0;
		for (const m of s.members.values()) m.wrapped.delete(1);
		await space.refreshInfo();
		expect(space.info.epoch).toBe(1);
		expect(space.currentEpoch()).toBe(1);
		// After a restart this device doesn't have epoch 1's key at all: it won't write rather
		// than fall back to epoch 0.
		await space.stop();
		const again = await openSpace(host, id, spaceId, store);
		expect(again.canEncrypt(0)).toBe(true);
		expect(again.currentEpoch()).toBe(-1);
	});

	it("after trusting a newer key, accepts older-epoch writes only up to where each doc stood", async () => {
		const { host, id, spaceId } = await setupHost();
		const space = await openSpace(host, id, spaceId);
		await eventually(() => space.canEncrypt(0) && space.index.ydoc.getMap("keys").has("0") && !space.index.hasPending, 3000, "committed");
		const head = space.heads.get("index") ?? space.index.lastSeq;
		expect(head).toBeGreaterThan(0n);
		expect(space.epochAllowed("index", 0, head + 1n)).toBe("ok");
		await rotate(host, space, 1);
		await eventually(() => space.epochAllowed("index", 0, head + 1n) !== "wait", 3000, "cut recorded");
		expect(space.epochAllowed("index", 0, head)).toBe("ok");
		// (The cut may include the commitment written right after rotating, but nothing later.)
		expect(space.epochAllowed("index", 0, head + 2n)).toBe("reject");
		expect(space.epochAllowed("index", 1, head + 5n)).toBe("ok");
		expect(space.epochAllowed("some-new-doc", 0, 1n)).toBe("reject");
	});
});

describe("a newer key not trusted yet", () => {
	it("holds writes until it's trusted, instead of retrying every second", async () => {
		const { host, id, spaceId } = await setupHost();
		const space = await openSpace(host, id, spaceId);
		await eventually(() => space.canEncrypt(0) && space.index.ydoc.getMap("keys").has("0") && !space.index.hasPending, 3000, "committed");
		// Another of the user's devices rotated; its commitment hasn't arrived here yet.
		const key1 = injectKey(host, spaceId, 1);
		await space.refreshInfo();
		let pushes = 0;
		const send = space.conn.send.bind(space.conn);
		space.conn.send = ((m: Parameters<typeof send>[0]) => {
			if (m?.case === "pushUpdate") pushes++;
			return send(m);
		}) as typeof send;
		space.index.ydoc.getMap("m").set("x", 1);
		await new Promise((r) => setTimeout(r, 1500));
		expect(pushes).toBe(0);
		expect(space.index.hasPending).toBe(true);
		// The commitment arrives: the write goes out under the new key.
		space.index.ydoc.getMap<string>("keys").set("1", JSON.stringify(makeCommitment(id, spaceId, 1, key1)));
		await eventually(() => !space.index.hasPending, 3000, "sent");
		expect(space.currentEpoch()).toBe(1);
	});
});

describe("writes by former writers", () => {
	/** Alex's shared folder with Bob as an editor; Bob writes a note and saves a version of another. */
	async function bobWritesThenLeaves() {
		const { host, id: alex } = await setupHost();
		const conn = new HostConnection({ host: "http://mock", identity: alex, deviceId: "setup", clientVersion: "test", WebSocketImpl: host.WebSocket });
		conn.start();
		await waitOnline(conn);
		const shareId = (await createSpace(conn, alex, "Team", SpaceKind.SHARE)).spaceId;
		conn.stop();
		const bob = identityFromSeed(randomBytes(32));
		host.addUser(bob.signPk, bob.boxPk);
		const s = host.spaces.get(shareId)!;
		const key0 = unwrapKey(s.members.get(b64u(alex.signPk))!.wrapped.get(0)!, alex);
		s.members.set(b64u(bob.signPk), { signPk: bob.signPk, boxPk: bob.boxPk, role: SpaceRole.EDITOR, wrapped: new Map([[0, wrapKey(key0, bob.boxPk)]]) });

		const a = await openSpace(host, alex, shareId);
		await eventually(() => a.canEncrypt(0) && a.index.ydoc.getMap("writers").has(b64u(bob.signPk)) && !a.index.hasPending, 3000, "Alex vouched for Bob");
		const b = await openSpace(host, bob, shareId);
		await eventually(() => b.canEncrypt(0), 3000, "Bob trusts the key");
		const note = await b.acquireSynced("note");
		note.ydoc.getMap("m").set("bob", 1);
		const snap = await b.acquireSynced("snap");
		snap.ydoc.getMap("m").set("bob", 1);
		await eventually(() => !note.hasPending && !snap.hasPending, 3000, "Bob's writes sent");
		(snap as unknown as { putSnapshot(): void }).putSnapshot();
		await eventually(() => !!s.docs.get("snap")?.snapshot, 3000, "Bob's saved version stored");
		snap.ydoc.getMap("m").set("bob2", 1);
		await eventually(() => !snap.hasPending, 3000, "and one more change");

		// Bob is removed.
		s.members.delete(b64u(bob.signPk));
		await a.refreshInfo();
		return { host, alex, shareId, s, key0, a };
	}

	const entries = (d: { ydoc: Y.Doc }) => [...d.ydoc.getMap("m").keys()].sort();

	it("still load on a device that knew them as a writer", async () => {
		const { a } = await bobWritesThenLeaves();
		expect(entries(await a.acquireSynced("note"))).toEqual(["bob"]);
		const snap = await a.acquireSynced("snap");
		expect(entries(snap)).toEqual(["bob", "bob2"]);
		expect(snap.isSynced).toBe(true);
	});

	it("still load on a device that opens the folder after they left, but forged writes don't", async () => {
		const { host, alex, shareId, s, key0 } = await bobWritesThenLeaves();
		// Someone who was never a member, with the key.
		const mallory = identityFromSeed(randomBytes(32));
		const forged = new Y.Doc();
		forged.getMap("m").set("mallory", 1);
		const doc = host.doc(s, "note");
		const payload = seal(key0, Y.encodeStateAsUpdate(forged), ad.update(shareId, "note", 0));
		doc.latest += 1n;
		doc.updates.push({ seq: doc.latest, epoch: 0, author: mallory.signPk, payload, sig: sign(mallory, sigMsg.update(shareId, "note", 0, payload)) } as never);
		const fdoc = host.doc(s, "forged");
		const fpayload = seal(key0, Y.encodeStateAsUpdate(forged), ad.snapshot(shareId, "forged", 0));
		fdoc.latest = 1n;
		fdoc.snapshot = { baseSeq: 1n, epoch: 0, author: mallory.signPk, payload: fpayload, sig: sign(mallory, sigMsg.snapshot(shareId, "forged", 1n, 0, fpayload)) };

		const a2 = await openSpace(host, alex, shareId);
		await eventually(() => a2.canEncrypt(0), 3000, "trusted");
		expect(entries(await a2.acquireSynced("note"))).toEqual(["bob"]);
		expect(entries(await a2.acquireSynced("snap"))).toEqual(["bob", "bob2"]);
		// A refused saved version doesn't send the device round in circles.
		let subscribes = 0;
		const send = a2.conn.send.bind(a2.conn);
		a2.conn.send = ((m: Parameters<typeof send>[0]) => {
			if (m?.case === "subscribe" && m.value?.docId === "forged") subscribes++;
			return send(m);
		}) as typeof send;
		const f = await a2.acquireSynced("forged", 2000);
		await new Promise((r) => setTimeout(r, 200));
		expect(entries(f)).toEqual([]);
		expect(f.isSynced).toBe(true);
		expect(subscribes).toBe(1);
	});
});
