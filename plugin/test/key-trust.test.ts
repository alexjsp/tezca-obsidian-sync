// Key trust (key-trust.ts) in SpaceSync, against the mock host: which keys a device will encrypt with.
import { afterEach, describe, expect, it } from "vitest";
import { HostConnection } from "../src/core/connection";
import { newSpaceKey, wrapKey, type Identity } from "../src/core/crypto";
import { listSpaces, waitOnline } from "../src/core/setup";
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
