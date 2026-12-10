// Notes larger than the 4 MiB the server takes in one update, against the real Go server.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MirrorNotice } from "../../src/core/mirror";
import { MemoryVault } from "../../src/core/vault";
import { eventually } from "../helpers";
import { claimAdmin, startDevice, startServer, type Device, type RealServer } from "./server";

let server: RealServer;
let devices: Device[] = [];

beforeEach(async () => {
	server = await startServer();
}, 120_000);
afterEach(async () => {
	await Promise.all(devices.map((d) => d.engine.stop()));
	devices = [];
	await server?.stop();
});

/** A long transcript of about `mb` MB, not all ASCII. */
function transcript(mb: number): string {
	const lines: string[] = [];
	for (let i = 0, n = 0; n < mb * 1024 * 1024; i++) {
		const l = `[${String(i).padStart(6, "0")}] Speaker ${i % 7}: we talked about the spec — naïve approach vs. the 新しい one 😀`;
		lines.push(l);
		n += new TextEncoder().encode(l).length + 1;
	}
	return lines.join("\n") + "\n";
}

describe("notes over 4 MiB (real server)", () => {
	it("a note already on disk and one written later both sync whole to another device", async () => {
		const alex = await claimAdmin(server, "Alex");
		const spec = transcript(5);
		const vault = new MemoryVault();
		vault.files.set("Percolator specs.md", spec);
		const a = await startDevice(server, alex, "a", vault);
		devices.push(a);
		const notices: MirrorNotice[] = [];
		a.engine.notices.on((n) => notices.push(n));
		const b = await startDevice(server, alex, "b");
		devices.push(b);
		await eventually(() => b.vault.files.get("Percolator specs.md") === spec, 60_000, "b has the note from startup");

		const bigger = transcript(9);
		await a.vault.userWrite("Later.md", bigger);
		await eventually(() => b.vault.files.get("Later.md") === bigger, 60_000, "b has the note written later");

		// An edit to the big note on the other device comes back.
		await b.vault.userWrite("Percolator specs.md", spec + "Action items: ship it.\n");
		await eventually(() => a.vault.files.get("Percolator specs.md") === spec + "Action items: ship it.\n", 30_000, "a has b's edit");
		await a.engine.idle();
		expect(a.engine.currentStatus().unsent).toBe(0);
		expect([...a.vault.files.keys()].filter((p) => p.includes("(conflict"))).toEqual([]);
		expect(notices).toEqual([]);
	}, 120_000);
});
