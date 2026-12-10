// HostConnection against hosts that never finish signing in.
import { create, toBinary } from "@bufbuild/protobuf";
import { afterEach, describe, expect, it } from "vitest";
import { ServerFrameSchema } from "../src/proto/tezca/v1/sync_pb";
import { HostConnection, type WSLike } from "../src/core/connection";
import { identityFromSeed, randomBytes } from "../src/core/crypto";
import { waitOnline } from "../src/core/setup";
import { eventually } from "./helpers";

/** A socket that opens and then says nothing (or only the login challenge) unless told to. */
class SilentWS implements WSLike {
	static made: SilentWS[] = [];
	static challenge = false;
	binaryType = "";
	readyState = 1;
	closed = false;
	onopen: ((ev: unknown) => void) | null = null;
	onclose: ((ev: unknown) => void) | null = null;
	onerror: ((ev: unknown) => void) | null = null;
	onmessage: ((ev: { data: unknown }) => void) | null = null;
	constructor(_url: string) {
		SilentWS.made.push(this);
		if (SilentWS.challenge)
			setTimeout(() => {
				const frame = create(ServerFrameSchema, { msg: { case: "challenge", value: { nonce: randomBytes(32), serverId: "srv", protocolVersion: 1 } } });
				this.onmessage?.({ data: toBinary(ServerFrameSchema, frame) });
			}, 0);
	}
	send(): void {}
	close(): void {
		this.closed = true;
	}
}

let conn: HostConnection | null = null;
afterEach(() => {
	conn?.stop();
	conn = null;
	SilentWS.made = [];
	SilentWS.challenge = false;
});

function connect(opts: { authTimeoutMs?: number; checkServerId?: (id: string) => Promise<boolean> } = {}) {
	conn = new HostConnection({ host: "http://silent", identity: identityFromSeed(randomBytes(32)), deviceId: "d", clientVersion: "test", WebSocketImpl: SilentWS, ...opts });
	conn.start();
	return conn;
}

describe("HostConnection sign-in", () => {
	it("gives up on a host that never finishes signing in, and tries again", async () => {
		const c = connect({ authTimeoutMs: 50 });
		expect(c.status).toBe("connecting");
		await eventually(() => c.status === "offline", 2000, "gave up");
		expect(SilentWS.made[0].closed).toBe(true);
		await eventually(() => SilentWS.made.length === 2, 2000, "tried again");
	});

	it("doesn't hang when checking the server's identity fails", async () => {
		SilentWS.challenge = true;
		const c = connect({ checkServerId: () => Promise.reject(new Error("store closed")) });
		await eventually(() => c.status === "offline", 2000, "gave up");
		expect(SilentWS.made[0].closed).toBe(true);
	});

	it("waiting to be online ends when the connection is stopped", async () => {
		const c = connect();
		const waiting = waitOnline(c, 60_000);
		c.stop();
		await expect(waiting).rejects.toThrow(/stopped/);
		await expect(waitOnline(c, 60_000)).rejects.toThrow(/stopped/);
	});

	it("reconnect now starts a new attempt when one is stuck connecting", () => {
		const c = connect();
		c.reconnectNow();
		expect(SilentWS.made.length).toBe(2);
		expect(SilentWS.made[0].closed).toBe(true);
		expect(c.status).toBe("connecting");
	});
});
