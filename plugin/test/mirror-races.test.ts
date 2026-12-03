// Renames, deletes and co-editing that interleave across devices.
import { afterEach, describe, expect, it } from "vitest";
import { MemoryVault } from "../src/core/vault";
import { converged, setupHost, snapshotVault, startClient, type Client } from "./helpers";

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

