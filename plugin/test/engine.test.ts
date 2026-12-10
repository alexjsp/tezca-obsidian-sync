import { afterEach, describe, expect, it } from "vitest";
import { compaction } from "../src/core/doc-sync";
import { SyncEngine } from "../src/core/engine";
import { MemoryStore } from "../src/core/store";
import { MemoryVault } from "../src/core/vault";
import { converged, eventually, setupHost, snapshotVault, startClient, type Client } from "./helpers";

let clients: Client[] = [];
afterEach(async () => {
	await Promise.all(clients.map((c) => c.engine.stop()));
	clients = [];
});

async function pair(seed?: { a?: Record<string, string>; b?: Record<string, string> }) {
	const { host, id, spaceId } = await setupHost();
	const va = new MemoryVault();
	for (const [p, c] of Object.entries(seed?.a ?? {})) {
		va.files.set(p, c);
		const dir = p.split("/").slice(0, -1).join("/");
		if (dir) va.folders.add(dir);
	}
	const a = await startClient(host, id, spaceId, "A", va);
	clients.push(a);
	const vb = new MemoryVault();
	for (const [p, c] of Object.entries(seed?.b ?? {})) vb.files.set(p, c);
	const b = await startClient(host, id, spaceId, "B", vb);
	clients.push(b);
	return { host, id, spaceId, a, b };
}

describe("sync engine (mock host)", () => {
	it("uploads an existing vault and materialises it on a fresh device", async () => {
		const { a, b } = await pair({ a: { "Welcome.md": "# hi\n", "notes/one.md": "one", "notes/deep/two.md": "two" } });
		await converged(a, b);
		expect(snapshotVault(b.vault)).toEqual({ "Welcome.md": "# hi\n", "notes/deep/two.md": "two", "notes/one.md": "one" });
		expect(b.vault.folders.has("notes/deep")).toBe(true);
	});

	it("propagates creates, edits, renames and deletes live", async () => {
		const { a, b } = await pair();
		await a.vault.userWrite("x.md", "first");
		await converged(a, b);
		expect(b.vault.files.get("x.md")).toBe("first");

		await b.vault.userWrite("x.md", "first, then edited on B");
		await converged(a, b);
		expect(a.vault.files.get("x.md")).toBe("first, then edited on B");

		await a.vault.rename("x.md", "folder/y.md");
		await converged(a, b);
		expect(b.vault.files.has("x.md")).toBe(false);
		expect(b.vault.files.get("folder/y.md")).toBe("first, then edited on B");

		await b.vault.remove("folder/y.md");
		await converged(a, b);
		expect(a.vault.files.has("folder/y.md")).toBe(false);
	});

	it("renames folders with their contents", async () => {
		const { a, b } = await pair({ a: { "proj/a.md": "A", "proj/sub/b.md": "B" } });
		await converged(a, b);
		await a.vault.rename("proj", "archive/proj");
		await converged(a, b);
		expect(snapshotVault(b.vault)).toEqual({ "archive/proj/a.md": "A", "archive/proj/sub/b.md": "B" });
		// The old folder doesn't linger on the other device.
		await eventually(() => !b.vault.folders.has("proj") && !b.vault.folders.has("proj/sub"));
		expect([...b.vault.folders].sort()).toEqual(["archive", "archive/proj", "archive/proj/sub"]);
	});

	it("removes a folder renamed elsewhere while this device was closed (and doesn't re-add it)", async () => {
		const { host, id, spaceId, a, b } = await pair({ a: { "proj/a.md": "A", "proj/sub/b.md": "B", "keep/c.md": "C" } });
		await converged(a, b);
		await b.engine.stop();
		await a.vault.rename("proj", "archive/proj");
		await eventually(() => a.engine.currentStatus().unsent === 0);
		const b2 = await startClient(host, id, spaceId, "B", b.vault, b.store);
		clients.push(b2);
		await converged(a, b2);
		expect(snapshotVault(b2.vault)).toEqual({ "archive/proj/a.md": "A", "archive/proj/sub/b.md": "B", "keep/c.md": "C" });
		await eventually(() => !b2.vault.folders.has("proj"));
		await converged(a, b2);
		expect([...a.vault.folders].sort()).toEqual(["archive", "archive/proj", "archive/proj/sub", "keep"]);
		expect([...b2.vault.folders].sort()).toEqual(["archive", "archive/proj", "archive/proj/sub", "keep"]);
	});

	it("merges concurrent edits to the same note", async () => {
		const { a, b } = await pair({ a: { "n.md": "alpha\n\nbeta\n\ngamma\n" } });
		await converged(a, b);
		await Promise.all([a.vault.userWrite("n.md", "ALPHA\n\nbeta\n\ngamma\n"), b.vault.userWrite("n.md", "alpha\n\nbeta\n\ngamma\n\ndelta\n")]);
		await converged(a, b);
		expect(a.vault.files.get("n.md")).toBe("ALPHA\n\nbeta\n\ngamma\n\ndelta\n");
	});

	it("syncs offline edits from both sides after reconnect", async () => {
		const { host, a, b } = await pair({ a: { "n.md": "one\n\ntwo\n\nthree\n" } });
		await converged(a, b);
		host.dropAll();
		const realWs = host.WebSocket;
		void realWs;
		await a.vault.userWrite("n.md", "ONE\n\ntwo\n\nthree\n");
		await b.vault.userWrite("n.md", "one\n\ntwo\n\nthree\n\nfour\n");
		await b.vault.userWrite("b-only.md", "made offline");
		await converged(a, b);
		expect(a.vault.files.get("n.md")).toBe("ONE\n\ntwo\n\nthree\n\nfour\n");
		expect(a.vault.files.get("b-only.md")).toBe("made offline");
	});

	it("counts edits made offline as waiting until the server has them", async () => {
		const { host, a, b } = await pair({ a: { "n.md": "one\n", "m.md": "two\n" } });
		await converged(a, b);
		expect(a.engine.currentStatus().unsent).toBe(0);
		host.down = true;
		host.dropAll();
		await eventually(() => a.engine.currentStatus().conn !== "online", 2000, "offline");
		await a.vault.userWrite("n.md", "one, edited\n");
		await a.vault.userWrite("m.md", "two, edited\n");
		await eventually(() => a.engine.currentStatus().unsent >= 2, 2000, "edits waiting");
		await a.engine.idle();
		expect(a.engine.currentStatus().unsent).toBe(2);
		host.down = false;
		a.engine.conn.reconnectNow();
		await eventually(() => a.engine.currentStatus().unsent === 0, 8000, "sent");
	});

	it("restart: picks up edits made while the plugin was not running", async () => {
		const { host, id, spaceId, a, b } = await pair({ a: { "n.md": "base\n" } });
		await converged(a, b);
		await b.engine.stop();
		clients = clients.filter((c) => c !== b);
		// Edit on disk while B is "closed", and edit remotely on A.
		b.vault.files.set("n.md", "base\nlocal line\n");
		b.vault.files.set("new-offline.md", "created while closed");
		await a.vault.userWrite("other.md", "from A");
		await a.engine.idle();
		const b2 = await startClient(host, id, spaceId, "B", b.vault, b.store);
		clients.push(b2);
		await converged(a, b2);
		expect(a.vault.files.get("n.md")).toBe("base\nlocal line\n");
		expect(a.vault.files.get("new-offline.md")).toBe("created while closed");
		expect(b2.vault.files.get("other.md")).toBe("from A");
	});

	it("restart: a file deleted while closed is deleted everywhere (no resurrection)", async () => {
		const { host, id, spaceId, a, b } = await pair({ a: { "gone.md": "bye", "keep.md": "keep" } });
		await converged(a, b);
		await b.engine.stop();
		clients = clients.filter((c) => c !== b);
		b.vault.files.delete("gone.md");
		const b2 = await startClient(host, id, spaceId, "B", b.vault, b.store);
		clients.push(b2);
		await converged(a, b2);
		expect(a.vault.files.has("gone.md")).toBe(false);
		expect(b2.vault.files.has("gone.md")).toBe(false);
	});

	it("restart: deleted while closed, but edited remotely meanwhile → edit wins", async () => {
		const { host, id, spaceId, a, b } = await pair({ a: { "n.md": "v1" } });
		await converged(a, b);
		await b.engine.stop();
		clients = clients.filter((c) => c !== b);
		b.vault.files.delete("n.md");
		await a.vault.userWrite("n.md", "v2 from A");
		await a.engine.idle();
		await eventually(() => true, 300);
		const b2 = await startClient(host, id, spaceId, "B", b.vault, b.store);
		clients.push(b2);
		await converged(a, b2);
		expect(b2.vault.files.get("n.md")).toBe("v2 from A");
	});

	it("remote delete of a locally modified (unsynced) file revives it", async () => {
		const { host, id, spaceId, a, b } = await pair({ a: { "n.md": "v1" } });
		await converged(a, b);
		await b.engine.stop();
		clients = clients.filter((c) => c !== b);
		b.vault.files.set("n.md", "v1 + local edit while closed");
		await a.vault.remove("n.md");
		await eventually(() => !a.engine.mirror!.index.live().some((e) => e.path === "n.md"), 5000, "A's delete");
		await a.engine.idle();
		const b2 = await startClient(host, id, spaceId, "B", b.vault, b.store);
		clients.push(b2);
		await converged(a, b2);
		expect(a.vault.files.get("n.md")).toBe("v1 + local edit while closed");
	});

	it("new device with pre-existing different content keeps the synced version and preserves the local one", async () => {
		const { host, id, spaceId, a } = await pair({ a: { "n.md": "server version" } });
		await a.engine.idle();
		const vc = new MemoryVault();
		vc.files.set("n.md", "my unrelated local version");
		const c = await startClient(host, id, spaceId, "C", vc, new MemoryStore());
		clients.push(c);
		await converged(a, c);
		expect(c.vault.files.get("n.md")).toBe("server version");
		const conflict = [...c.vault.files.keys()].find((p) => p.includes("(conflict"));
		expect(conflict).toBeDefined();
		expect(c.vault.files.get(conflict!)).toBe("my unrelated local version");
		// conflict copies are local-only
		expect([...a.vault.files.keys()].some((p) => p.includes("(conflict"))).toBe(false);
	});

	it("concurrent creates at the same path resolve deterministically", async () => {
		const { host, a, b } = await pair();
		host.dropAll();
		await a.vault.userWrite("same.md", "from A");
		await b.vault.userWrite("same.md", "from B");
		await converged(a, b);
		const files = snapshotVault(a.vault);
		expect(Object.values(files).sort()).toEqual(["from A", "from B"]);
		expect(Object.keys(files)).toContain("same.md");
	});

	it("deleting the file at a collided path only deletes that file", async () => {
		const { host, a, b } = await pair();
		host.down = true;
		host.dropAll();
		await a.vault.userWrite("same.md", "lineage A");
		await b.vault.userWrite("same.md", "lineage B");
		await a.engine.idle();
		await b.engine.idle();
		host.down = false;
		a.engine.conn.reconnectNow();
		b.engine.conn.reconnectNow();
		// B deletes its file immediately, possibly before the collision is resolved on disk.
		await b.vault.remove("same.md");
		await converged(a, b);
		const all = Object.values(snapshotVault(a.vault));
		expect(all).toContain("lineage A");
		expect(all).not.toContain("lineage B");
	});

	it("a note created offline is uploaded after a restart that is also offline", async () => {
		const { host, id, spaceId, a, b } = await pair({ a: { "x.md": "x" } });
		await converged(a, b);
		host.down = true;
		host.dropAll();
		await a.vault.userWrite("offline.md", "made offline");
		await a.engine.idle();
		await a.engine.stop();
		clients = clients.filter((c) => c !== a);
		const a2 = await startClient(host, id, spaceId, "A", a.vault, a.store, undefined, 200);
		clients.push(a2);
		host.down = false;
		a2.engine.conn.reconnectNow();
		b.engine.conn.reconnectNow();
		await converged(a2, b);
		expect(b.vault.files.get("offline.md")).toBe("made offline");
	});

	it("keeps edits made while the startup reconcile is still running", async () => {
		const seed: Record<string, string> = {};
		for (let i = 0; i < 40; i++) seed[`n${String(i).padStart(3, "0")}.md`] = `note ${i}\n`;
		const { host, id, spaceId, a } = await pair({ a: seed });
		await converged(a);
		// The new device's startup reconcile writes one note, then is held before writing any other until
		// the user has edited that note, so the edit always lands mid-reconcile.
		let release!: () => void;
		const held = new Promise<void>((r) => (release = r));
		let first: string | null = null;
		class HeldVault extends MemoryVault {
			async write(path: string, content: string) {
				first ??= path;
				if (path !== first) await held;
				return super.write(path, content);
			}
		}
		const vault = new HeldVault();
		const engine = new SyncEngine({ host: "http://mock", identity: id, deviceId: "C", deviceName: "C", spaceId, store: new MemoryStore(), vault, clientVersion: "test", WebSocketImpl: host.WebSocket, http: host.http, startupWaitMs: 3000 });
		const starting = engine.start();
		await eventually(() => first !== null && vault.files.has(first), 10_000, "first note written");
		const edited = first!;
		expect(engine.mirror!.isReady).toBe(false);
		await vault.userWrite(edited, `${vault.files.get(edited)}typed during startup\n`);
		const typed = vault.files.get(edited);
		release();
		await starting;
		const c = { name: "C", vault, store: new MemoryStore(), engine };
		clients.push(c);
		await converged(a, c);
		expect(a.vault.files.get(edited)).toBe(typed);
	});

	it("a verify queued before a local delete doesn't bring the file back", async () => {
		const { a, b } = await pair({ a: { "n.md": "v1" } });
		await converged(a, b);
		const mirror = b.engine.mirror! as unknown as { enqueue(fn: () => Promise<void>): Promise<void> };
		// Keep B's mirror busy so the next two things queue up behind it, in this order:
		let release!: () => void;
		void mirror.enqueue(() => new Promise<void>((r) => (release = r)));
		await a.vault.userWrite("n.md", "v2 from A"); // 1. a remote edit → B queues a verify of n.md
		await new Promise((r) => setTimeout(r, 400));
		await b.vault.remove("n.md"); // 2. B deletes the file; its event queues after the verify
		await new Promise((r) => setTimeout(r, 50));
		release();
		await converged(a, b);
		expect(b.vault.files.has("n.md")).toBe(false);
		expect(a.vault.files.has("n.md")).toBe(false);
	});

	it("a rename made while sync is starting stays a rename (concurrent edits elsewhere survive)", async () => {
		const { host, id, spaceId, a, b } = await pair({ a: { "n.md": "base\n" } });
		await converged(a, b);
		await a.engine.stop();
		clients = clients.filter((c) => c !== a);
		host.latency = 40; // slow host: A's startup reconcile waits a while
		const engine = new SyncEngine({ host: "http://mock", identity: id, deviceId: "A", deviceName: "A", spaceId, store: a.store, vault: a.vault, clientVersion: "test", WebSocketImpl: host.WebSocket, http: host.http, startupWaitMs: 3000 });
		const starting = engine.start();
		await eventually(() => engine.mirror !== null, 3000, "mirror created");
		await new Promise((r) => setTimeout(r, 100));
		expect(engine.mirror!.isReady).toBe(false);
		await a.vault.rename("n.md", "renamed.md"); // during startup
		await b.vault.userWrite("n.md", "base\nedit from B\n"); // concurrently, on B
		await starting;
		host.latency = 0;
		const a2 = { ...a, engine };
		clients.push(a2);
		await converged(a2, b);
		expect(a2.vault.files.get("renamed.md")).toBe("base\nedit from B\n");
		expect(b.vault.files.has("n.md")).toBe(false);
		expect(engine.mirror!.index.live().filter((e) => e.kind === "md").length).toBe(1);
	});

	it("restart: a file moved (and edited) while closed stays the same note", async () => {
		const { host, id, spaceId, a, b } = await pair({ a: { "notes/n.md": "one\ntwo\nthree\nfour\n" } });
		await converged(a, b);
		await b.engine.stop();
		clients = clients.filter((c) => c !== b);
		// While B is closed: the file is moved and edited on disk; meanwhile A edits it too.
		const text = b.vault.files.get("notes/n.md") as string;
		b.vault.files.delete("notes/n.md");
		b.vault.files.set("archive/n.md", text + "five (moved and edited while closed)\n");
		b.vault.folders.add("archive");
		await a.vault.userWrite("notes/n.md", "ONE\ntwo\nthree\nfour\n");
		await a.engine.idle();
		const b2 = await startClient(host, id, spaceId, "B", b.vault, b.store);
		clients.push(b2);
		await converged(a, b2);
		expect(a.vault.files.has("notes/n.md")).toBe(false);
		expect(a.vault.files.get("archive/n.md")).toBe("ONE\ntwo\nthree\nfour\nfive (moved and edited while closed)\n");
		expect(a.engine.mirror!.index.live().filter((e) => e.kind === "md").length).toBe(1);
	});

	it("ignores hidden folders", async () => {
		const { a, b } = await pair({ a: { ".obsidian/app.json": "{}", "img.png": "binary", "ok.md": "ok" } });
		await converged(a, b);
		expect([...b.vault.files.keys()].sort()).toEqual(["img.png", "ok.md"]);
	});

	it("compacts long histories into snapshots and new devices load from them", async () => {
		compaction.updates = 10;
		const { host, id, spaceId, a, b } = await pair({ a: { "n.md": "" } });
		await converged(a, b);
		let text = "";
		for (let i = 0; i < 30; i++) {
			text += `line ${i}\n`;
			await a.vault.userWrite("n.md", text);
			await new Promise((r) => setTimeout(r, 15));
		}
		await converged(a, b);
		const space = [...host.spaces.values()][0];
		await eventually(() => [...space.docs.values()].some((d) => d.snapshot !== null), 8000, "snapshot");
		const c = await startClient(host, id, spaceId, "C");
		clients.push(c);
		await converged(a, c);
		expect(c.vault.files.get("n.md")).toBe(text);
		const d = [...space.docs.values()].find((x) => x.snapshot)!;
		expect(d.updates.every((u) => u.seq > d.snapshot!.baseSeq)).toBe(true);
		compaction.updates = 500;
	});
});

describe("presence", () => {
	it("someone opening a note late sees the cursors already there straight away", async () => {
		const { a, b } = await pair({ a: { "n.md": "hello" } });
		await converged(a, b);
		const id = a.engine.mirror!.index.live().find((e) => e.path === "n.md")!.id;
		const da = await a.engine.mirror!.space.acquireSynced(id);
		da.getAwareness().setLocalStateField("user", { name: "A" });
		await new Promise((r) => setTimeout(r, 300));
		// B opens the note afterwards.
		const db = await b.engine.mirror!.space.acquireSynced(id);
		db.getAwareness().setLocalStateField("user", { name: "B" });
		const names = (aw: ReturnType<typeof da.getAwareness>) => [...aw.getStates().values()].map((s) => (s as { user?: { name?: string } }).user?.name);
		await eventually(() => names(db.getAwareness()).includes("A") && names(da.getAwareness()).includes("B"), 2000, "both see each other");
		a.engine.mirror!.space.release(id);
		b.engine.mirror!.space.release(id);
	});
});

describe("stopping", () => {
	it("still disconnects when part of sync fails to shut down", async () => {
		const { host, id, spaceId } = await setupHost();
		const a = await startClient(host, id, spaceId, "A");
		a.engine.mirror!.stop = () => Promise.reject(new Error("vault went away"));
		await a.engine.stop();
		expect(a.engine.conn.status).toBe("stopped");
	});

	it("a space still stops when a note fails to close", async () => {
		const { host, id, spaceId } = await setupHost();
		const a = await startClient(host, id, spaceId, "A");
		clients.push(a);
		const doc = await a.engine.space!.acquire("note");
		doc.close = () => Promise.reject(new Error("store closed"));
		await a.engine.space!.stop();
	});

	it("a note that failed to load can be opened again", async () => {
		const { host, id, spaceId } = await setupHost();
		const store = new MemoryStore();
		const a = await startClient(host, id, spaceId, "A", new MemoryVault(), store);
		clients.push(a);
		const getDoc = store.getDoc.bind(store);
		store.getDoc = (key) => (key.endsWith("/note") ? Promise.reject(new Error("read failed")) : getDoc(key));
		await expect(a.engine.space!.acquire("note")).rejects.toThrow("read failed");
		store.getDoc = getDoc;
		await expect(a.engine.space!.acquire("note")).resolves.toBeTruthy();
	});

	it("a note failing to load while the connection drops leaves no unhandled error", async () => {
		const { host, id, spaceId } = await setupHost();
		const store = new MemoryStore();
		const a = await startClient(host, id, spaceId, "A", new MemoryVault(), store);
		clients.push(a);
		const unhandled: unknown[] = [];
		const onUnhandled = (e: unknown) => unhandled.push(e);
		process.on("unhandledRejection", onUnhandled);
		try {
			const getDoc = store.getDoc.bind(store);
			let fail!: () => void;
			store.getDoc = (key) => (key.endsWith("/note") ? new Promise((_, reject) => (fail = () => reject(new Error("read failed")))) : getDoc(key));
			const loading = a.engine.space!.acquire("note");
			await eventually(() => fail !== undefined, 2000, "loading the note");
			a.engine.conn.stop();
			fail();
			await expect(loading).rejects.toThrow("read failed");
			await new Promise((r) => setTimeout(r, 50));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});

describe("safety brake", () => {
	async function massDeleteWhileClosed() {
		const files: Record<string, string> = {};
		for (let i = 0; i < 24; i++) files[`bulk/n${i}.md`] = `note ${i}`;
		const { host, id, spaceId, a, b } = await pair({ a: files });
		await converged(a, b);
		await b.engine.stop();
		clients = clients.filter((c) => c !== b);
		for (let i = 0; i < 22; i++) b.vault.files.delete(`bulk/n${i}.md`);
		const b2 = await startClient(host, id, spaceId, "B", b.vault, b.store);
		clients.push(b2);
		return { a, b2 };
	}
	const count = (v: MemoryVault) => [...v.files.keys()].filter((p) => p.startsWith("bulk/")).length;

	it("pauses a mass delete made while closed; restoring brings the files back", async () => {
		const { a, b2 } = await massDeleteWhileClosed();
		await b2.engine.idle();
		await a.engine.idle();
		expect(count(a.vault)).toBe(24);
		expect(count(b2.vault)).toBe(2);
		expect(b2.engine.currentStatus().paused).toBe(true);
		expect(a.engine.currentStatus().paused).toBe(false);
		b2.engine.restoreMissing();
		expect(b2.engine.currentStatus().paused).toBe(false);
		await eventually(() => count(b2.vault) === 24, 8000, "files restored");
		expect(count(a.vault)).toBe(24);
	});

	it("force full reconcile applies the paused deletes everywhere", async () => {
		const { a, b2 } = await massDeleteWhileClosed();
		await b2.engine.idle();
		expect(count(a.vault)).toBe(24);
		expect(b2.engine.currentStatus().paused).toBe(true);
		await b2.engine.forceReconcile();
		expect(b2.engine.currentStatus().paused).toBe(false);
		await eventually(() => count(a.vault) === 2, 8000, "deletes reach A");
		expect(count(b2.vault)).toBe(2);
	});
});

describe("local safety copies", () => {
	it("keeps the old text before sync overwrites most of a closed note, not for small edits", async () => {
		const long = "A long note with plenty of text in it.\n".repeat(20);
		const { a, b } = await pair({ a: { "n.md": long } });
		await converged(a, b);
		await a.vault.userWrite("n.md", long + "One more line.\n");
		await converged(a, b);
		expect(b.vault.backups.size).toBe(0); // a small edit: no copy
		await a.vault.userWrite("n.md", "Oops, almost everything is gone.\n");
		await converged(a, b);
		expect(b.vault.files.get("n.md")).toBe("Oops, almost everything is gone.\n");
		const copies = [...b.vault.backups.entries()];
		expect(copies.length).toBe(1);
		expect(copies[0][0]).toMatch(/^\.tezca-backup\/\d{4}-\d{2}-\d{2}\/\d{9}\/n\.md$/);
		expect(copies[0][1]).toBe(long + "One more line.\n");
	});
});

describe("startup cost", () => {
	/** Counts reads per vault path and doc loads per store key. */
	class CountingVault extends MemoryVault {
		reads = new Map<string, number>();
		private count(p: string) {
			this.reads.set(p, (this.reads.get(p) ?? 0) + 1);
		}
		async read(p: string) {
			this.count(p);
			return super.read(p);
		}
		async readBinary(p: string) {
			this.count(p);
			return super.readBinary(p);
		}
	}
	class CountingStore extends MemoryStore {
		loaded: string[] = [];
		async getDoc(key: string) {
			this.loaded.push(key);
			return super.getDoc(key);
		}
	}

	/** Upload a vault from a first device, wait until the host has acknowledged every note, stop. */
	async function uploaded(files: Record<string, string | Uint8Array>) {
		const { host, id, spaceId } = await setupHost();
		const vault = new CountingVault();
		for (const [p, c] of Object.entries(files)) {
			vault.files.set(p, c);
			const dir = p.split("/").slice(0, -1).join("/");
			if (dir) vault.folders.add(dir);
		}
		const store = new CountingStore();
		const first = await startClient(host, id, spaceId, "A", vault, store);
		await first.engine.idle();
		const notes = first.engine.mirror!.index.live().filter((e) => e.kind === "md");
		await eventually(async () => {
			for (const e of notes) if ((await store.getDoc(`${spaceId}/${e.id}`))?.pending.length !== 0) return false;
			return true;
		}, 5000, "uploads acknowledged");
		await first.engine.stop();
		vault.reads.clear();
		store.loaded = [];
		return { host, id, spaceId, vault, store };
	}

	it("a restart reads each unchanged file once", async () => {
		const { host, id, spaceId, vault, store } = await uploaded({ "a.md": "one", "b.md": "two", "img.png": new Uint8Array([1, 2, 3]) });
		const c = await startClient(host, id, spaceId, "A", vault, store);
		clients.push(c);
		await c.engine.idle();
		expect(Object.fromEntries([...vault.reads].filter(([p]) => !p.startsWith(".")))).toEqual({ "a.md": 1, "b.md": 1, "img.png": 1 });
	});

	it("the first start after a vault is uploaded loads none of its notes", async () => {
		const { host, id, spaceId, vault, store } = await uploaded({ "a.md": "one", "dir/b.md": "two" });
		const c = await startClient(host, id, spaceId, "A", vault, store);
		await c.engine.idle();
		expect(store.loaded).toEqual([`${spaceId}/index`]);
		await c.engine.stop();
		// An edit made while closed is still picked up.
		vault.files.set("a.md", "one, edited");
		const d = await startClient(host, id, spaceId, "A", vault, store);
		clients.push(d);
		const other = await startClient(host, id, spaceId, "B");
		clients.push(other);
		await eventually(() => other.vault.files.get("a.md") === "one, edited", 8000, "edit reaches B");
	});

	it("a new device doesn't wait a round trip per note", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 200; i++) files[`n${i}.md`] = `note ${i}`;
		const { host, id, spaceId } = await uploaded(files);
		host.latency = 25; // 50 ms round trips: one per note would take 10 s
		const started = Date.now();
		const b = await startClient(host, id, spaceId, "B");
		clients.push(b);
		await eventually(() => b.vault.files.size === 200, 10_000, "all notes");
		expect(Date.now() - started).toBeLessThan(4000);
		expect(b.vault.files.get("n199.md")).toBe("note 199");
	});
});
