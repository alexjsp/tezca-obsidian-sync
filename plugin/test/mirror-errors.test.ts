// A file that can't be read or written (a name the OS refuses, a locked file, a full disk) must not
// stop the rest of the vault from syncing.
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryVault } from "../src/core/vault";
import { converged, eventually, setupHost, startClient, type Client } from "./helpers";

let clients: Client[] = [];
afterEach(async () => {
	await Promise.all(clients.map((c) => c.engine.stop()));
	clients = [];
});

/** A vault whose reads/writes of some paths fail, like a locked file or a name Windows refuses. */
class FailingVault extends MemoryVault {
	failWrite = new Set<string>();
	failRead = new Set<string>();
	override async write(path: string, content: string) {
		if (this.failWrite.has(path)) throw new Error(`EBUSY: ${path}`);
		return super.write(path, content);
	}
	override async read(path: string) {
		if (this.failRead.has(path)) throw new Error(`EBUSY: ${path}`);
		return super.read(path);
	}
}

describe("a file the vault can't write", () => {
	it("doesn't stop other files arriving, is retried, and is reported once", async () => {
		const { host, id, spaceId } = await setupHost();
		const a = await startClient(host, id, spaceId, "A", new MemoryVault());
		clients.push(a);
		const vb = new FailingVault();
		vb.failWrite.add("bad.md");
		const b = await startClient(host, id, spaceId, "B", vb);
		clients.push(b);
		const errors: string[] = [];
		b.engine.mirror!.notices.on((n) => n.kind === "error" && errors.push(n.message));

		await a.vault.userWrite("bad.md", "can't be written on B");
		for (let i = 0; i < 5; i++) await a.vault.userWrite(`good${i}.md`, `good ${i}`);
		await eventually(() => [0, 1, 2, 3, 4].every((i) => vb.files.get(`good${i}.md`) === `good ${i}`), 8000, "good files on B");
		// Retried (more than once) while it keeps failing, but the user hears about it once.
		await new Promise((r) => setTimeout(r, 700));
		expect(errors.filter((m) => m.includes("bad.md"))).toHaveLength(1);

		vb.failWrite.clear();
		await eventually(() => vb.files.get("bad.md") === "can't be written on B", 8000, "bad.md written once possible");
	});
});

describe("a file the vault can't read at startup", () => {
	it("doesn't stop the startup reconcile", async () => {
		const { host, id, spaceId } = await setupHost();
		const va = new MemoryVault();
		va.files.set("locked.md", "locked");
		va.files.set("moved.md", "moved text");
		va.files.set("other.md", "other");
		const a = await startClient(host, id, spaceId, "A", va);
		clients.push(a);
		const b = await startClient(host, id, spaceId, "B", new FailingVault());
		clients.push(b);
		await converged(a, b);
		await b.engine.stop();
		clients = clients.filter((c) => c !== b);

		// While B is closed: A edits a note, and on B a note is moved (so the startup reconcile
		// compares the untracked file's text) and another becomes unreadable.
		await a.vault.userWrite("other.md", "other, edited on A");
		await a.engine.idle();
		const vb = b.vault as FailingVault;
		vb.files.set("elsewhere.md", vb.files.get("moved.md")!);
		vb.files.delete("moved.md");
		vb.failRead.add("locked.md");
		vb.failRead.add("elsewhere.md");

		const b2 = await startClient(host, id, spaceId, "B", vb, b.store);
		clients.push(b2);
		expect(b2.engine.mirror!.isReady).toBe(true);
		await eventually(() => vb.files.get("other.md") === "other, edited on A", 8000, "A's edit on B");
	});
});

describe("a local delete event for a file that is still there", () => {
	it("is not synced as a delete", async () => {
		const { host, id, spaceId } = await setupHost();
		const va = new MemoryVault();
		va.files.set("keep.md", "keep me");
		const a = await startClient(host, id, spaceId, "A", va);
		clients.push(a);
		const b = await startClient(host, id, spaceId, "B", new MemoryVault());
		clients.push(b);
		await converged(a, b);
		// A spurious delete event (e.g. from a config-folder scan that failed to list the file).
		const listeners = (va as unknown as { listeners: Set<(e: unknown) => void> }).listeners;
		for (const l of listeners) l({ type: "delete", path: "keep.md", kind: "file" });
		await a.engine.idle();
		await new Promise((r) => setTimeout(r, 300));
		await converged(a, b);
		expect(b.vault.files.get("keep.md")).toBe("keep me");
		expect(va.files.get("keep.md")).toBe("keep me");
	});
});

describe("failed mirror tasks", () => {
	it("don't leave unhandled promise rejections", async () => {
		const unhandled = vi.fn();
		process.on("unhandledRejection", unhandled);
		try {
			const { host, id, spaceId } = await setupHost();
			const va = new FailingVault();
			const a = await startClient(host, id, spaceId, "A", va);
			clients.push(a);
			// Handling the create event fails (the file can't be read).
			va.failRead.add("x.md");
			await va.userWrite("x.md", "x");
			await new Promise((r) => setTimeout(r, 50));
			await a.engine.idle();
			await new Promise((r) => setTimeout(r, 50));
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off("unhandledRejection", unhandled);
		}
	});
});
