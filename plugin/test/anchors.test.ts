// Key anchors: fingerprints of trusted keys that reach a device from the user's other devices
// past the host (a pairing link, the mount table), so a newly opened space doesn't have to fall
// back to trusting whatever key it's handed when its index is empty.
import { afterEach, describe, expect, it } from "vitest";
import { HostConnection } from "../src/core/connection";
import { newSpaceKey, wrapKey, type Identity } from "../src/core/crypto";
import { LOCAL_ORIGIN } from "../src/core/mirror";
import { createSpace, listSpaces, waitOnline } from "../src/core/setup";
import { SpaceSync } from "../src/core/space";
import { MemoryStore } from "../src/core/store";
import { SpaceKind } from "../src/proto/tezca/v1/sync_pb";
import { eventually, setupHost, startClient, type Client } from "./helpers";
import type { MockHost } from "./mock-host";

const open: { conn: HostConnection; space: SpaceSync }[] = [];
let clients: Client[] = [];
afterEach(async () => {
	for (const o of open.splice(0)) {
		await o.space.stop();
		o.conn.stop();
	}
	await Promise.all(clients.map((c) => c.engine.stop()));
	clients = [];
});

async function openSpace(host: MockHost, id: Identity, spaceId: string, store = new MemoryStore()): Promise<SpaceSync> {
	const conn = new HostConnection({ host: "http://mock", identity: id, deviceId: "dev", clientVersion: "test", WebSocketImpl: host.WebSocket });
	conn.start();
	await waitOnline(conn);
	const info = (await listSpaces(conn)).find((s) => s.spaceId === spaceId)!;
	const space = new SpaceSync(conn, store, id, info);
	await space.start();
	open.push({ conn, space });
	return space;
}

/** The host serves an empty index for the space, and hands this user `key` for epoch 0. */
function withholdIndexAndSwapKey(host: MockHost, spaceId: string, key: Uint8Array) {
	const s = host.spaces.get(spaceId)!;
	s.docs.delete("index");
	for (const m of s.members.values()) m.wrapped.set(0, wrapKey(key, m.boxPk));
}

describe("key anchors from a pairing link", () => {
	it("a newly paired device whose index is withheld trusts only the keys the link vouched for", async () => {
		const { host, id, spaceId } = await setupHost();
		const first = await openSpace(host, id, spaceId);
		await eventually(() => first.canEncrypt(0) && first.index.ydoc.getMap("keys").has("0") && !first.index.hasPending, 3000, "first device committed");
		const anchors = first.trustedFingerprints();
		const real = first.keyFor(0);

		withholdIndexAndSwapKey(host, spaceId, newSpaceKey());
		const store = new MemoryStore();
		await SpaceSync.addAnchors(store, spaceId, anchors);
		const paired = await openSpace(host, id, spaceId, store);
		await paired.index.whenSynced();
		await new Promise((r) => setTimeout(r, 50));
		expect(paired.canEncrypt(0)).toBe(false);
		expect(paired.currentEpoch()).toBe(-1);

		// The real key, with the index still withheld: trusted through the anchor alone.
		withholdIndexAndSwapKey(host, spaceId, real);
		const store2 = new MemoryStore();
		await SpaceSync.addAnchors(store2, spaceId, anchors);
		const ok = await openSpace(host, id, spaceId, store2);
		expect(ok.canEncrypt(0)).toBe(true); // (even before its index syncs)
	});

	it("without an anchor (an older link) a space with no commitments still falls back to the key it holds", async () => {
		const { host, id, spaceId } = await setupHost();
		withholdIndexAndSwapKey(host, spaceId, newSpaceKey());
		const space = await openSpace(host, id, spaceId);
		await space.index.whenSynced();
		await eventually(() => space.canEncrypt(0), 2000, "trust on first use");
	});
});

describe("key anchors in the mount table", () => {
	async function sharedFolderOnA() {
		const { host, id, spaceId } = await setupHost();
		const conn = new HostConnection({ host: "http://mock", identity: id, deviceId: "setup", clientVersion: "test", WebSocketImpl: host.WebSocket });
		conn.start();
		await waitOnline(conn);
		const shareId = (await createSpace(conn, id, "Team", SpaceKind.SHARE)).spaceId;
		conn.stop();
		const a = await startClient(host, id, spaceId, "A");
		clients.push(a);
		a.engine.mounts!.set(shareId, "Team", LOCAL_ORIGIN);
		await eventually(() => a.engine.shares.has(shareId), 5000, "A mounted the share");
		await eventually(() => !!a.engine.mounts!.get(shareId)?.keys?.["0"] && !a.engine.space!.index.hasPending, 5000, "A vouched for its key in the mount table");
		return { host, id, spaceId, shareId, a };
	}

	it("a second device opening the share with its index withheld doesn't trust a different key", async () => {
		const { host, id, spaceId, shareId } = await sharedFolderOnA();
		withholdIndexAndSwapKey(host, shareId, newSpaceKey());
		const b = await startClient(host, id, spaceId, "B");
		clients.push(b);
		await eventually(() => b.engine.shares.has(shareId), 5000, "B mounted the share");
		const space = b.engine.shares.get(shareId)!.space;
		await space.index.whenSynced();
		expect(space.canEncrypt(0)).toBe(false);
		expect(space.currentEpoch()).toBe(-1);
	});

	it("and does trust the right key, even with the index withheld", async () => {
		const { host, id, spaceId, shareId, a } = await sharedFolderOnA();
		withholdIndexAndSwapKey(host, shareId, a.engine.shares.get(shareId)!.space.keyFor(0));
		const b = await startClient(host, id, spaceId, "B");
		clients.push(b);
		await eventually(() => b.engine.shares.has(shareId), 5000, "B mounted the share");
		expect(b.engine.shares.get(shareId)!.space.canEncrypt(0)).toBe(true);
	});
});
