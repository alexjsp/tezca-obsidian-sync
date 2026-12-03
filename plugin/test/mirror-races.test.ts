// Renames, deletes and co-editing that interleave across devices.
import { afterEach, describe, expect, it } from "vitest";
import { textOf } from "../src/core/mirror";
import { MemoryStore } from "../src/core/store";
import { MemoryVault } from "../src/core/vault";
import { converged, eventually, setupHost, snapshotVault, startClient, type Client } from "./helpers";

let clients: Client[] = [];
afterEach(async () => {
	await Promise.all(clients.map((c) => c.engine.stop()));
	clients = [];
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function pair(seed: Record<string, string>) {
	const { host, id, spaceId } = await setupHost();
	const va = new MemoryVault();
	for (const [p, c] of Object.entries(seed)) {
		va.files.set(p, c);
		const dir = p.split("/").slice(0, -1).join("/");
		if (dir) va.folders.add(dir);
	}
	const a = await startClient(host, id, spaceId, "A", va);
	clients.push(a);
	const b = await startClient(host, id, spaceId, "B", new MemoryVault());
	clients.push(b);
	await converged(a, b);
	return { host, id, spaceId, a, b };
}

/** Stop B, run `whileClosed` on A, then start B again from its saved state. */
async function whileBClosed(env: Awaited<ReturnType<typeof pair>>, whileClosed: () => Promise<void>): Promise<Client> {
	const { host, id, spaceId, a, b } = env;
	await b.engine.stop();
	clients = clients.filter((c) => c !== b);
	await whileClosed();
	await a.engine.idle();
	await sleep(300);
	const b2 = await startClient(host, id, spaceId, "B", b.vault, b.store);
	clients.push(b2);
	await converged(a, b2);
	return b2;
}

const allPaths = (c: Client) => [...c.vault.files.keys()].filter((p) => !p.startsWith(".")).sort();

describe("a rename onto the path of a deleted note", () => {
	it("while the other device is closed: the renamed note wins, the deleted one stays deleted", async () => {
		const env = await pair({ "x.md": "OLD X deleted", "z.md": "Z content kept" });
		const b2 = await whileBClosed(env, async () => {
			await env.a.vault.remove("x.md");
			await env.a.engine.idle();
			await env.a.vault.rename("z.md", "x.md");
		});
		expect(snapshotVault(env.a.vault)).toEqual({ "x.md": "Z content kept" });
		expect(snapshotVault(b2.vault)).toEqual({ "x.md": "Z content kept" });
		expect(allPaths(b2)).toEqual(["x.md"]);
	});

	it("live, in one index update: the renamed note wins", async () => {
		const { a, b } = await pair({ "x.md": "OLD X deleted", "z.md": "Z content kept" });
		await a.vault.remove("x.md");
		await a.vault.rename("z.md", "x.md");
		await a.engine.idle();
		await converged(a, b);
		expect(snapshotVault(a.vault)).toEqual({ "x.md": "Z content kept" });
		expect(snapshotVault(b.vault)).toEqual({ "x.md": "Z content kept" });
		expect(allPaths(b)).toEqual(["x.md"]);
	});

	it("an edit made to the deleted note while closed is kept, and the rename still lands", async () => {
		const env = await pair({ "x.md": "OLD X deleted", "z.md": "Z content kept" });
		// B edits x.md while closed, A deletes it and renames z.md onto it.
		const b2 = await whileBClosed(env, async () => {
			env.b.vault.files.set("x.md", "OLD X deleted, but edited on B");
			await env.a.vault.remove("x.md");
			await env.a.engine.idle();
			await env.a.vault.rename("z.md", "x.md");
		});
		await converged(env.a, b2);
		expect(env.a.vault.files.get("x.md")).toBe("Z content kept");
		expect(b2.vault.files.get("x.md")).toBe("Z content kept");
		// B's edit survives somewhere on B, and z.md doesn't come back.
		expect([...b2.vault.files.values()]).toContain("OLD X deleted, but edited on B");
		expect(allPaths(env.a)).not.toContain("z.md");
		expect(allPaths(b2)).not.toContain("z.md");
	});

	it("a chain of renames while closed (x → y, then z → x) moves both notes", async () => {
		const env = await pair({ "x.md": "X text", "z.md": "Z text" });
		const b2 = await whileBClosed(env, async () => {
			await env.a.vault.rename("x.md", "y.md");
			await env.a.engine.idle();
			await env.a.vault.rename("z.md", "x.md");
		});
		expect(snapshotVault(b2.vault)).toEqual({ "x.md": "Z text", "y.md": "X text" });
		expect(allPaths(b2)).toEqual(["x.md", "y.md"]);
	});

	for (const closed of [true, false])
		it(`two notes swapping names ${closed ? "while closed" : "live"} keep their text`, async () => {
			const env = await pair({ "x.md": "X text", "z.md": "Z text" });
			const swap = async () => {
				await env.a.vault.rename("x.md", "t.md");
				await env.a.vault.rename("z.md", "x.md");
				await env.a.vault.rename("t.md", "z.md");
			};
			let b = env.b;
			if (closed) b = await whileBClosed(env, swap);
			else {
				await swap();
				await converged(env.a, b);
			}
			expect(snapshotVault(env.a.vault)).toEqual({ "x.md": "Z text", "z.md": "X text" });
			expect(snapshotVault(b.vault)).toEqual({ "x.md": "Z text", "z.md": "X text" });
			expect(allPaths(b)).toEqual(["x.md", "z.md"]);
		});
});

describe("a note renamed and then deleted elsewhere", () => {
	it("while the other device is closed: it stays deleted", async () => {
		const env = await pair({ "old.md": "hello\n", "keep.md": "k" });
		const b2 = await whileBClosed(env, async () => {
			await env.a.vault.rename("old.md", "new.md");
			await env.a.engine.idle();
			await sleep(300);
			await env.a.vault.remove("new.md");
		});
		expect(allPaths(env.a)).toEqual(["keep.md"]);
		expect(allPaths(b2)).toEqual(["keep.md"]);
	});

	it("a folder renamed and then deleted while closed stays deleted", async () => {
		const env = await pair({ "d/one.md": "one", "d/sub/two.md": "two", "keep.md": "k" });
		const b2 = await whileBClosed(env, async () => {
			await env.a.vault.rename("d", "e");
			await env.a.engine.idle();
			await sleep(300);
			for (const p of ["e/sub/two.md", "e/one.md", "e/sub", "e"]) await env.a.vault.remove(p);
		});
		expect(allPaths(env.a)).toEqual(["keep.md"]);
		expect(allPaths(b2)).toEqual(["keep.md"]);
		expect([...b2.vault.folders].filter((f) => !f.startsWith("."))).toEqual([]);
	});

	it("an edit made while closed still beats the delete", async () => {
		const env = await pair({ "old.md": "hello\n", "keep.md": "k" });
		const b2 = await whileBClosed(env, async () => {
			env.b.vault.files.set("old.md", "hello\nedited on B\n");
			await env.a.vault.rename("old.md", "new.md");
			await env.a.engine.idle();
			await sleep(300);
			await env.a.vault.remove("new.md");
		});
		await converged(env.a, b2);
		expect(Object.values(snapshotVault(b2.vault))).toContain("hello\nedited on B\n");
	});
});

describe("co-editing while a collaborator renames the note", () => {
	it("an open editor's lagging save doesn't leave an '(edited on …)' copy behind", async () => {
		const { host, id, spaceId } = await setupHost();
		const va = new MemoryVault();
		va.files.set("n.md", "base\n");
		const a = await startClient(host, id, spaceId, "A", va);
		clients.push(a);
		let bound = false;
		const b = await startClient(host, id, spaceId, "B", new MemoryVault(), new MemoryStore(), (p) => bound && p === "n.md");
		clients.push(b);
		await converged(a, b);
		bound = true;
		const docId = b.engine.mirror!.docIdFor("n.md")!;
		const bd = await b.engine.space!.acquireSynced(docId, 3000);
		const ad = await a.engine.space!.acquireSynced(docId, 3000);
		try {
			// B's editor types (straight into the CRDT); A types too, which reaches B.
			textOf(bd).insert(5, "X\n");
			await eventually(() => textOf(ad).toString().includes("X"));
			textOf(ad).insert(0, "Y");
			await eventually(() => textOf(bd).toString().startsWith("Y"));
			// Obsidian on B saves the editor text from just before A's keystroke arrived.
			await b.vault.userWrite("n.md", "base\nX\n");
			await b.engine.idle();
			// A renames the note.
			await a.vault.rename("n.md", "m.md");
			await a.engine.idle();
			await sleep(1500);
			await a.engine.idle();
			await b.engine.idle();
			const files = (c: Client) => [...c.vault.files.keys()].filter((p) => !p.startsWith(".")).sort();
			expect(files(a)).toEqual(["m.md"]);
			expect(files(b)).toEqual(["m.md"]);
			expect(textOf(bd).toString()).toBe("Ybase\nX\n");
		} finally {
			b.engine.space!.release(docId);
			a.engine.space!.release(docId);
		}
	});
});
