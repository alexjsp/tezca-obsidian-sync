// A guest's note edit that would take them over their storage quota, against the real Go server.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MirrorNotice } from "../../src/core/mirror";
import { linkParams } from "../../src/core/setup";
import { MemoryVault } from "../../src/core/vault";
import { eventually } from "../helpers";
import { claimAdmin, hostlessGuest, startDevice, startServer, type Device, type RealServer, type User } from "./server";

let server: RealServer;
let devices: Device[] = [];

beforeEach(async () => {
	server = await startServer({ TEZCA_GUEST_QUOTA_MB: "1" });
}, 120_000);
afterEach(async () => {
	await Promise.all(devices.map((d) => d.engine.stop()));
	devices = [];
	await server?.stop();
});

async function device(user: User, name: string, files: Record<string, string> = {}) {
	const vault = new MemoryVault();
	for (const [p, c] of Object.entries(files)) {
		vault.files.set(p, c);
		vault.folders.add(p.split("/")[0]);
	}
	const d = await startDevice(server, user, name, vault);
	devices.push(d);
	return d;
}

const text = (d: Device, p: string) => d.vault.files.get(p);
const copies = (d: Device) => [...d.vault.files.keys()].filter((p) => p.includes("(conflict"));

describe("guest storage quota (real server)", () => {
	it("a guest's edit over their quota is kept as a conflict copy, and the note stays as everyone has it", async () => {
		const alex = await claimAdmin(server, "Alex");
		const a = await device(alex, "a", { "Family/notes.md": "hello" });
		const spaceId = await a.engine.shareFolder("Family", "Family");
		await eventually(() => a.engine.shares.has(spaceId), 10_000, "mounted");
		await a.engine.idle();
		const link = await a.engine.createInvite(spaceId, "editor");
		const gus = await hostlessGuest(server, "Gus", link);
		const g = await device(gus, "g");
		const p = linkParams(link)!;
		await g.engine.joinShare(p.token, p.k, async () => "Family", p.host);
		await eventually(() => text(g, "Family/notes.md") === "hello", 10_000, "guest gets the share");
		const notices: MirrorNotice[] = [];
		g.engine.notices.on((n) => notices.push(n));

		// 1.5 MB: under the 4 MiB update limit, over the 1 MB quota.
		const big = "hello\n" + "lorem ipsum ".repeat(125_000);
		await g.vault.userWrite("Family/notes.md", big);

		await eventually(() => copies(g).length === 1 && text(g, "Family/notes.md") === "hello", 15_000, "conflict copy");
		const [copy] = copies(g);
		expect(copy).toMatch(/^Family\/notes \(conflict g .*\)\.md$/);
		expect(text(g, copy)).toBe(big);
		const refused = notices.filter((n) => n.kind === "conflict");
		expect(refused).toHaveLength(1);
		expect(refused[0].message).toContain("you're over your storage quota on this server");
		await a.engine.idle();
		expect(text(a, "Family/notes.md")).toBe("hello");
		expect(copies(a)).toEqual([]);
	});
});
