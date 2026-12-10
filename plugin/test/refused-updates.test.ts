// Local changes to a note that the host refuses for good (too large, over quota, no longer allowed) are kept as a
// conflict copy, and the note goes back to what everyone else has.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { b64u } from "../src/core/crypto";
import { limits } from "../src/core/doc-sync";
import { SpaceRole } from "../src/proto/tezca/v1/sync_pb";
import { textOf, type MirrorNotice } from "../src/core/mirror";
import { converged, eventually, setupHost, startClient, type Client } from "./helpers";

const LIMIT = 16 * 1024;
let clients: Client[] = [];
let was = 0;
beforeEach(() => {
	was = limits.maxUpdateBytes;
	limits.maxUpdateBytes = LIMIT;
});
afterEach(async () => {
	await Promise.all(clients.map((c) => c.engine.stop()));
	clients = [];
	limits.maxUpdateBytes = was;
});

async function pair() {
	const { host, id, spaceId } = await setupHost();
	host.maxUpdateBytes = LIMIT;
	const a = await startClient(host, id, spaceId, "A");
	const b = await startClient(host, id, spaceId, "B");
	clients.push(a, b);
	const notices: MirrorNotice[] = [];
	a.engine.notices.on((n) => notices.push(n));
	await a.vault.userWrite("Note.md", "the shared text");
	await converged(a, b);
	return { host, id, spaceId, a, b, notices };
}

const copies = (c: Client) => [...c.vault.files.keys()].filter((p) => p.includes("(conflict"));

/**
 * Make a note's doc hold `text` in one change, as a paste in an open editor does, and put it on disk
 * as Obsidian then saves it (unseen by the mirror, as a bound editor's saves are).
 */
async function paste(c: Client, path: string, text: string) {
	const docId = c.engine.mirror!.docIdFor(path)!;
	const doc = await c.engine.space!.acquireSynced(docId, 3000);
	try {
		const t = textOf(doc);
		doc.ydoc.transact(() => {
			t.delete(0, t.length);
			t.insert(0, text);
		}, "editor");
		c.vault.files.set(path, text);
	} finally {
		c.engine.space!.release(docId);
	}
}

describe("notes larger than one push", () => {
	it("a note several times the host's limit syncs, in pieces, whether new or edited", async () => {
		const { host, a, b, notices } = await pair();
		const big = Array.from({ length: 6_000 }, (_, i) => `line ${i}: ünïcödé 漢字 😀`).join("\n");
		expect(new TextEncoder().encode(big).length).toBeGreaterThan(LIMIT * 5);
		await a.vault.userWrite("Big.md", big);
		await a.vault.userWrite("Note.md", "the shared text\n" + big);
		await eventually(() => b.vault.files.get("Big.md") === big && b.vault.files.get("Note.md") === "the shared text\n" + big, 15_000, "B has both");
		await converged(a, b);
		expect(copies(a)).toEqual([]);
		expect(notices).toEqual([]);
		for (const sizes of host.pushSizes.values()) for (const n of sizes) expect(n).toBeLessThanOrEqual(LIMIT);
	});
});

describe("updates the host refuses", () => {
	it("keeps a change too large to sync as a conflict copy, and the note converges again", async () => {
		const { a, b, notices } = await pair();
		const big = "the shared text\n" + "x".repeat(LIMIT * 2);
		// One change too large for the host, as a paste in an open editor makes (disk changes go in pieces).
		await paste(a, "Note.md", big);

		await eventually(() => copies(a).length === 1 && a.vault.files.get("Note.md") === "the shared text", 8000, "conflict copy");
		const [copy] = copies(a);
		expect(copy).toMatch(/^Note \(conflict A .*\)\.md$/);
		expect(a.vault.files.get(copy)).toBe(big);
		const refused = notices.filter((n) => n.kind === "conflict");
		expect(refused).toHaveLength(1);
		expect(refused[0].message).toBe(`"Note.md" couldn't be synced because the change was too large for the server, so your version was saved as "${copy}".`);

		// Edits from here on reach the other device: they no longer build on the refused change.
		await a.vault.userWrite("Note.md", "the shared text, edited on A");
		await converged(a, b);
		expect(b.vault.files.get("Note.md")).toBe("the shared text, edited on A");
		// The copy stays on A only.
		expect(copies(b)).toEqual([]);
		expect(a.vault.files.get(copy)).toBe(big);
		expect(notices.filter((n) => n.kind === "conflict")).toHaveLength(1);
	});

	it("keeps a change made over the guest storage quota as a conflict copy", async () => {
		const { host, id, a, b, notices } = await pair();
		host.overQuota.add(b64u(id.signPk));
		await a.vault.userWrite("Note.md", "the shared text, and more");

		await eventually(() => copies(a).length === 1 && a.vault.files.get("Note.md") === "the shared text", 8000, "conflict copy");
		const [copy] = copies(a);
		expect(a.vault.files.get(copy)).toBe("the shared text, and more");
		const refused = notices.filter((n) => n.kind === "conflict");
		expect(refused).toHaveLength(1);
		expect(refused[0].message).toBe(
			`"Note.md" couldn't be synced because you're over your storage quota on this server, so your version was saved as "${copy}". Ask the server's admin for more room.`,
		);

		// With room again (and a reconnect), edits sync as usual.
		host.overQuota.clear();
		host.dropAll();
		await a.vault.userWrite("Note.md", "the shared text, later");
		await converged(a, b);
		expect(b.vault.files.get("Note.md")).toBe("the shared text, later");
		expect(copies(b)).toEqual([]);
	});

	it("keeps a change the host refused because write access was lost as a conflict copy", async () => {
		const { host, id, spaceId, a, b, notices } = await pair();
		// Made a viewer; this device hasn't heard yet, so its next push is refused.
		host.spaces.get(spaceId)!.members.get(b64u(id.signPk))!.role = SpaceRole.VIEWER;
		await a.vault.userWrite("Note.md", "the shared text, edited just too late");

		await eventually(() => copies(a).length === 1 && a.vault.files.get("Note.md") === "the shared text", 8000, "conflict copy");
		const [copy] = copies(a);
		expect(a.vault.files.get(copy)).toBe("the shared text, edited just too late");
		const refused = notices.filter((n) => n.kind === "conflict");
		expect(refused).toHaveLength(1);
		expect(refused[0].message).toContain("you can no longer edit this shared folder");
		await b.engine.idle();
		expect(b.vault.files.get("Note.md")).toBe("the shared text");
	});
});
