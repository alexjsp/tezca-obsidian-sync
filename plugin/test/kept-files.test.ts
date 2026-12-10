// Files deleted on another device that this device kept (local-only), and syncing them again.
import { afterEach, describe, expect, it, vi } from "vitest";
import { NO_CONFIG, type ConfigCategories } from "../src/core/config-sync";
import type { Identity } from "../src/core/crypto";
import { SyncEngine } from "../src/core/engine";
import { DiskMirror, type MirrorNotice } from "../src/core/mirror";
import { MemoryStore } from "../src/core/store";
import { MemoryVault } from "../src/core/vault";
import type { MockHost } from "./mock-host";
import { TEST_GUARDS, converged, eventually, setupHost, type Client } from "./helpers";

const ALL: ConfigCategories = { core: true, appearance: true, hotkeys: true, plugins: true, pluginCode: true };

let clients: Client[] = [];
afterEach(async () => {
	await Promise.all(clients.map((c) => c.engine.stop()));
	clients = [];
});

async function start(host: MockHost, id: Identity, spaceId: string, name: string, vault = new MemoryVault(), store = new MemoryStore(), categories = ALL) {
	const engine = new SyncEngine({
		host: "http://mock",
		identity: id,
		deviceId: name,
		deviceName: name,
		spaceId,
		store,
		vault,
		clientVersion: "test",
		WebSocketImpl: host.WebSocket,
		http: host.http,
		startupWaitMs: 3000,
		blobRetryMs: 200,
		config: { dir: ".obsidian", categories, ownPluginId: "tezca-sync" },
		deleteGuards: TEST_GUARDS,
	});
	const notices: MirrorNotice[] = [];
	engine.notices.on((n) => notices.push(n));
	await engine.start();
	const c = { name, vault, store, engine, notices };
	clients.push(c);
	return c;
}

/** Both devices have nothing left to do (their files can differ: kept files are local). */
async function settled(...cs: Client[]) {
	await new Promise((r) => setTimeout(r, 300));
	for (const c of cs) await c.engine.idle();
}

async function stop(c: Client) {
	await c.engine.stop();
	clients = clients.filter((x) => x !== c);
}

function seed(v: MemoryVault, files: Record<string, string>) {
	for (const [p, c] of Object.entries(files)) {
		v.files.set(p, c);
		const parts = p.split("/");
		for (let i = 1; i < parts.length; i++) v.folders.add(parts.slice(0, i).join("/"));
	}
}

async function text(v: MemoryVault, p: string): Promise<string | null> {
	const b = await v.readBinary(p);
	return b === null ? null : new TextDecoder().decode(b);
}

/**
 * Delete these files on a device and confirm it (that many at once, the delete guards ask first).
 * Its plugins are uninstalled too (or their code would be put back, see the delete guards).
 */
async function deleteConfirmed(c: { vault: MemoryVault; engine: SyncEngine }, paths: string[]) {
	c.vault.installed = [];
	for (const p of paths) await c.vault.remove(p);
	await eventually(() => c.engine.currentStatus().paused, 5000, "the deletes held until confirmed");
	await c.engine.forceReconcile();
}

/** A settings folder like the one in the incident: plugins with code, settings, a theme and a snippet. */
function settingsFolder(): Record<string, string> {
	const out: Record<string, string> = {
		".obsidian/app.json": '{"spellcheck":true}',
		".obsidian/appearance.json": '{"cssTheme":"Things","enabledCssSnippets":["wide"]}',
		".obsidian/hotkeys.json": '{"editor:toggle-bold":[]}',
		".obsidian/community-plugins.json": '["dataview","calendar","templater"]',
		".obsidian/themes/Things/manifest.json": '{"name":"Things"}',
		".obsidian/themes/Things/theme.css": "body{color:red}",
		".obsidian/snippets/wide.css": ".markdown-preview-view{max-width:none}",
	};
	for (const id of ["dataview", "calendar", "templater"]) {
		out[`.obsidian/plugins/${id}/main.js`] = `module.exports = "${id}";`;
		out[`.obsidian/plugins/${id}/manifest.json`] = `{"id":"${id}"}`;
		out[`.obsidian/plugins/${id}/styles.css`] = `.${id}{}`;
		out[`.obsidian/plugins/${id}/data.json`] = `{"${id}":1}`;
	}
	return out;
}

/**
 * Restart `b` after it lost track of (has no record of having synced) the files under `prefix`, as
 * the device in the incident had. A delete of those files from elsewhere then can't be told apart
 * from a local file that was never synced, so it's kept here, local-only.
 */
async function forgetSynced(b: Client, spaceId: string, prefix: string) {
	const key = `mirror/${spaceId}`;
	const st = (await b.store.get<{ baselines: Record<string, { path: string }> }>(key))!;
	for (const [id, base] of Object.entries(st.baselines)) if (base.path.startsWith(prefix)) delete st.baselines[id];
	await b.store.put(key, st);
}

const isLive = (c: Client, p: string) => c.engine.mirror!.index.live().some((e) => e.path === p);

describe("files kept after being deleted on another device", () => {
	it("syncs a whole settings folder kept after another device deleted it again, to every device", async () => {
		const { host, id, spaceId } = await setupHost();
		const files = settingsFolder();
		const paths = Object.keys(files).sort();
		const va = new MemoryVault();
		seed(va, files);
		const a = await start(host, id, spaceId, "A", va);
		const b = await start(host, id, spaceId, "B");
		await eventually(async () => (await Promise.all(paths.map((p) => b.vault.exists(p)))).every(Boolean), 8000, "B has the settings");
		await converged(a, b);
		await stop(b);

		// A deletes its whole settings folder (e.g. an app reinstall); B had lost its record of them.
		await deleteConfirmed(a, paths);
		await eventually(() => paths.every((p) => !isLive(a, p)) && a.engine.currentStatus().unsent === 0, 5000, "A deleted them");
		await a.engine.idle();
		await forgetSynced(b, spaceId, ".obsidian/");

		const b2 = await start(host, id, spaceId, "B", b.vault, b.store);
		await settled(a, b2);
		// B kept them, local-only: they don't come back on A, and B's notice says how to sync them.
		for (const p of paths) expect(await text(b2.vault, p)).toBe(files[p]);
		for (const p of paths) expect(a.vault.files.has(p)).toBe(false);
		expect((await b2.engine.keptAfterDelete()).sort()).toEqual(paths);

		const changed: number[] = [];
		b2.engine.localOnlyChanged.on(() => changed.push(1));
		expect(await b2.engine.resumeLocalOnly()).toBe(paths.length);
		expect(changed.length).toBeGreaterThan(0);
		expect(await b2.engine.keptAfterDelete()).toEqual([]);

		// Every file is back on A, with B's contents, and live in the index on both devices.
		await eventually(async () => (await Promise.all(paths.map(async (p) => (await text(a.vault, p)) === files[p]))).every(Boolean), 8000, "A has them back");
		await converged(a, b2);
		for (const p of paths) {
			expect(await text(a.vault, p)).toBe(files[p]);
			expect(await text(b2.vault, p)).toBe(files[p]);
			expect(isLive(a, p)).toBe(true);
			expect(isLive(b2, p)).toBe(true);
		}
		// One live entry each, no renamed duplicates or conflict copies anywhere.
		for (const c of [a, b2]) {
			const live = c.engine.mirror!.index.live().filter((e) => e.kind !== "folder").map((e) => e.path).sort();
			expect(live).toEqual(paths);
			expect([...c.vault.files.keys()].filter((p) => p.startsWith(".obsidian/")).sort()).toEqual(paths);
		}

		// Nothing loops: after a quiet spell and a restart of both, it's all still there and synced.
		await new Promise((r) => setTimeout(r, 500));
		await stop(a);
		await stop(b2);
		const a2 = await start(host, id, spaceId, "A", a.vault, a.store);
		const b3 = await start(host, id, spaceId, "B", b2.vault, b2.store);
		await converged(a2, b3);
		for (const p of paths) {
			expect(await text(a2.vault, p)).toBe(files[p]);
			expect(isLive(a2, p)).toBe(true);
		}
		expect(await b3.engine.keptAfterDelete()).toEqual([]);
		const kept = b2.notices.filter((n) => n.kind === "preserved");
		expect(kept.length).toBe(paths.length);
		expect(kept[0].message).toContain('To sync it again, choose "Review…" in Tezca\'s settings.');
		expect(kept[0].batch!.summary(139)).toContain('To sync them again, choose "Review…" in Tezca\'s settings.');
	});

	it("syncs a note kept after being deleted elsewhere again, and only the paths asked for", async () => {
		const { host, id, spaceId } = await setupHost();
		const va = new MemoryVault();
		seed(va, { "notes/kept.md": "mine\n", "notes/other.md": "also mine\n" });
		const a = await start(host, id, spaceId, "A", va, undefined, NO_CONFIG);
		const b = await start(host, id, spaceId, "B", undefined, undefined, NO_CONFIG);
		await converged(a, b);
		await stop(b);
		await a.vault.remove("notes/kept.md");
		await a.vault.remove("notes/other.md");
		await eventually(() => !isLive(a, "notes/kept.md") && !isLive(a, "notes/other.md") && a.engine.currentStatus().unsent === 0, 5000, "A deleted them");
		await a.engine.idle();
		await forgetSynced(b, spaceId, "notes/");
		const b2 = await start(host, id, spaceId, "B", b.vault, b.store, NO_CONFIG);
		await settled(a, b2);
		expect((await b2.engine.keptAfterDelete()).sort()).toEqual(["notes/kept.md", "notes/other.md"]);

		expect(await b2.engine.resumeLocalOnly(["notes/kept.md"])).toBe(1);
		await eventually(() => a.vault.files.get("notes/kept.md") === "mine\n", 5000, "A has the note back");
		await settled(a, b2);
		expect(isLive(a, "notes/kept.md")).toBe(true);
		expect(a.vault.files.has("notes/other.md")).toBe(false);
		expect(await b2.engine.keptAfterDelete()).toEqual(["notes/other.md"]);

		// An edit on A now reaches B: it's an ordinary synced note again.
		await a.vault.userWrite("notes/kept.md", "mine\nand an edit\n");
		await eventually(() => b2.vault.files.get("notes/kept.md") === "mine\nand an edit\n", 5000, "edit reaches B");
	});

	it("forgets a kept file deleted here, so a new file at its path syncs", async () => {
		const { host, id, spaceId } = await setupHost();
		const va = new MemoryVault();
		seed(va, { "kept.md": "mine\n" });
		const a = await start(host, id, spaceId, "A", va, undefined, NO_CONFIG);
		const b = await start(host, id, spaceId, "B", undefined, undefined, NO_CONFIG);
		await converged(a, b);
		await stop(b);
		await a.vault.remove("kept.md");
		await eventually(() => !isLive(a, "kept.md") && a.engine.currentStatus().unsent === 0, 5000, "A deleted it");
		await forgetSynced(b, spaceId, "kept.md");
		const b2 = await start(host, id, spaceId, "B", b.vault, b.store, NO_CONFIG);
		await settled(a, b2);
		expect(await b2.engine.keptAfterDelete()).toEqual(["kept.md"]);
		const forgotten = new Promise<void>((r) => b2.engine.localOnlyChanged.on(r));
		await b2.vault.remove("kept.md");
		await forgotten;
		await b2.vault.userWrite("kept.md", "a new note\n");
		await eventually(() => a.vault.files.get("kept.md") === "a new note\n", 5000, "the new note syncs");
	});

	it("never offers conflict copies", async () => {
		const { host, id, spaceId } = await setupHost();
		const va = new MemoryVault();
		va.files.set("f.bin", new Uint8Array([0]));
		const a = await start(host, id, spaceId, "A", va, undefined, NO_CONFIG);
		const b = await start(host, id, spaceId, "B", undefined, undefined, NO_CONFIG);
		await converged(a, b);
		// Concurrent edits: the losing side keeps its version as a local-only conflict copy.
		host.down = true;
		host.dropAll();
		await a.vault.userWriteBinary("f.bin", new Uint8Array([1, 1]));
		await b.vault.userWriteBinary("f.bin", new Uint8Array([2, 2]));
		await new Promise((r) => setTimeout(r, 200));
		host.down = false;
		await converged(a, b);
		const copies = [a, b].flatMap((c) => [...c.vault.files.keys()].filter((p) => p.includes("(conflict")).map((p) => ({ c, p })));
		expect(copies.length).toBe(1);
		const { c, p } = copies[0];
		expect((await c.engine.mirror!.localOnlyFiles()).map((f) => f.reason)).toEqual(["conflict-copy"]);
		expect(await c.engine.keptAfterDelete()).toEqual([]);
		expect(await c.engine.resumeLocalOnly([p])).toBe(0);
		expect(await c.engine.resumeLocalOnly()).toBe(0);
		await c.engine.idle();
		expect(isLive(c, p)).toBe(false);
	});

	it("tells conflict copies from kept files recorded by older versions (no reasons)", async () => {
		const { host, id, spaceId } = await setupHost();
		const vb = new MemoryVault();
		const copy = "n (conflict B 2026-12-03 0912).md";
		seed(vb, { [copy]: "old copy\n", "kept.md": "kept\n", ".obsidian/app.json": "{}" });
		const store = new MemoryStore();
		await store.put(`mirror/${spaceId}`, { baselines: {}, localOnly: [copy, "kept.md", ".obsidian/app.json"] });
		const a = await start(host, id, spaceId, "A", undefined, undefined, NO_CONFIG);
		const b = await start(host, id, spaceId, "B", vb, store, { ...NO_CONFIG, core: true });
		await settled(a, b);
		expect(await b.engine.keptAfterDelete()).toEqual([".obsidian/app.json", "kept.md"]);
		expect(await b.engine.resumeLocalOnly()).toBe(2);
		await eventually(() => a.vault.files.has("kept.md"), 5000, "kept.md syncs");
		await settled(a, b);
		expect(a.vault.files.has(copy)).toBe(false);
		expect(isLive(b, ".obsidian/app.json")).toBe(true);
		expect((await b.engine.mirror!.localOnlyFiles()).map((f) => f.path)).toEqual([copy]);
	});
});

describe("a kept file whose path gets a newer version from another device", () => {
	const LIST = ".obsidian/community-plugins.json";
	const FULL = '["dataview","calendar","templater"]'; // the incident's 30 plugins
	const FRESH = '["tezca-sync","obsidian42-brat"]'; // what Obsidian rewrote it to after a reset

	const backedUp = (c: Client, p: string) =>
		[...c.vault.backups].filter(([k]) => k.endsWith("/" + p)).map(([, v]) => (typeof v === "string" ? v : new TextDecoder().decode(v)));
	const blobOf = (c: Client, p: string) => c.engine.mirror!.index.live().find((e) => e.path === p)?.blob;

	/**
	 * The incident: A ("iPhone") deletes its settings folder; B ("Mac") had no record of syncing
	 * them, so it keeps them. Obsidian then writes a fresh plugin list on A while Tezca isn't
	 * running, and A starts again.
	 */
	async function incident(knownMtime: boolean) {
		const { host, id, spaceId } = await setupHost();
		const files = settingsFolder();
		const paths = Object.keys(files).sort();
		const va = new MemoryVault();
		seed(va, files);
		const a = await start(host, id, spaceId, "A", va);
		const b = await start(host, id, spaceId, "B");
		await eventually(async () => (await Promise.all(paths.map((p) => b.vault.exists(p)))).every(Boolean), 8000, "B has the settings");
		await converged(a, b);
		await stop(b);
		await deleteConfirmed(a, paths);
		await eventually(() => paths.every((p) => !isLive(a, p)) && a.engine.currentStatus().unsent === 0, 5000, "A deleted them");
		await a.engine.idle();
		await forgetSynced(b, spaceId, ".obsidian/");
		const b2 = await start(host, id, spaceId, "B", b.vault, b.store);
		await settled(a, b2);
		expect((await b2.engine.keptAfterDelete()).sort()).toEqual(paths);

		await stop(a);
		await new Promise((r) => setTimeout(r, 5));
		// Written while Tezca isn't running. Without a modification time (as 0.6.0 behaved, and as a
		// vault that can't tell would) the file can't be told from one kept from before the delete.
		seed(a.vault, { [LIST]: FRESH });
		if (knownMtime) a.vault.mtimes.set(LIST, Date.now());
		const a2 = await start(host, id, spaceId, "A", a.vault, a.store);
		await settled(a2, b2);
		return { host, id, spaceId, files, paths, a: a2, b: b2 };
	}

	it("brings another device's settings file over one this device kept, keeping this one as a safety copy (the incident)", async () => {
		const { files, paths, a, b } = await incident(false);
		// The cause: A found its own new file at a path deleted (by A) with no record of syncing it,
		// so it kept it as a file deleted elsewhere. Nothing at that path reached A after that.
		expect(await a.engine.keptAfterDelete()).toEqual([LIST]);
		expect(isLive(a, LIST)).toBe(false);

		// B syncs its kept files again: every one of them reaches A, the plugin list too.
		expect(await b.engine.resumeLocalOnly()).toBe(paths.length);
		await eventually(async () => (await Promise.all(paths.map(async (p) => (await text(a.vault, p)) === files[p]))).every(Boolean), 8000, "A has B's settings");
		await settled(a, b);
		expect(await text(a.vault, LIST)).toBe(FULL);
		expect(backedUp(a, LIST)).toContain(FRESH);
		expect(await a.engine.keptAfterDelete()).toEqual([]);
		expect(await b.engine.keptAfterDelete()).toEqual([]);
		for (const p of paths) expect(await text(b.vault, p)).toBe(files[p]);
		for (const c of [a, b]) expect([...c.vault.files.keys()].filter((p) => p.startsWith(".obsidian/")).sort()).toEqual(paths);

		// Nothing loops: the list stays B's, at one version, through a quiet spell.
		const blob = blobOf(a, LIST);
		await new Promise((r) => setTimeout(r, 500));
		await settled(a, b);
		expect(blobOf(a, LIST)).toEqual(blob);
		expect(blobOf(b, LIST)).toEqual(blob);
		expect(await text(a.vault, LIST)).toBe(FULL);
		expect(await text(b.vault, LIST)).toBe(FULL);
	});

	it("heals on start: a kept path that got a live entry while this device was closed syncs again", async () => {
		const { host, id, spaceId, files, paths, a, b } = await incident(false);
		// A note kept the same way, with different text on each side.
		await stop(a);
		seed(a.vault, { "n.md": "A's note\n" });
		await a.store.put(`mirror/${spaceId}`, {
			...(await a.store.get<object>(`mirror/${spaceId}`)),
			localOnly: [LIST, "n.md"],
			localOnlyReasons: { [LIST]: "kept-after-delete", "n.md": "kept-after-delete" },
		});
		await b.vault.userWrite("n.md", "B's note\n");
		await eventually(() => isLive(b, "n.md"), 5000, "B's note is synced");
		expect(await b.engine.resumeLocalOnly()).toBe(paths.length);
		await eventually(() => paths.every((p) => isLive(b, p) && blobOf(b, p)), 8000, "B's settings are synced");
		await settled(b);

		const a2 = await start(host, id, spaceId, "A", a.vault, a.store);
		await eventually(async () => (await text(a2.vault, LIST)) === FULL, 8000, "A has B's plugin list");
		await settled(a2, b);
		for (const p of paths) expect(await text(a2.vault, p)).toBe(files[p]);
		expect(backedUp(a2, LIST)).toContain(FRESH);
		expect(await a2.engine.keptAfterDelete()).toEqual([]);
		// The note: B's version is the synced one, A's is kept beside it as a conflict copy.
		expect(a2.vault.files.get("n.md")).toBe("B's note\n");
		const copies = [...a2.vault.files].filter(([p]) => p.startsWith("n (conflict A "));
		expect(copies.map(([, v]) => v)).toEqual(["A's note\n"]);
		expect(b.vault.files.get("n.md")).toBe("B's note\n");
	});

	it("doesn't overwrite another device's newer settings file with the kept one when syncing it again", async () => {
		const { host, id, spaceId } = await setupHost();
		const va = new MemoryVault();
		seed(va, { [LIST]: FULL });
		const a = await start(host, id, spaceId, "A", va);
		const b = await start(host, id, spaceId, "B");
		await eventually(() => b.vault.files.has(LIST), 5000, "B has the list");
		await converged(a, b);
		await stop(b);
		await a.vault.remove(LIST);
		await eventually(() => !isLive(a, LIST) && a.engine.currentStatus().unsent === 0, 5000, "A deleted it");
		await forgetSynced(b, spaceId, ".obsidian/");
		const b2 = await start(host, id, spaceId, "B", b.vault, b.store);
		await settled(a, b2);
		expect(await b2.engine.keptAfterDelete()).toEqual([LIST]);

		// While B is closed, A writes a new list. B starts, and its kept file is synced again
		// (from Tezca's settings) before B's startup reconcile has run: B takes A's newer list
		// rather than pushing its older one over it.
		await stop(b2);
		await a.vault.userWrite(LIST, FRESH);
		await eventually(() => !!blobOf(a, LIST) && a.engine.currentStatus().unsent === 0, 5000, "A's list is synced");
		let resumed: Promise<number> | undefined;
		const reconcile = DiskMirror.prototype.initialReconcile;
		const spy = vi.spyOn(DiskMirror.prototype, "initialReconcile").mockImplementationOnce(function (this: DiskMirror) {
			expect(this.index.live().some((e) => e.path === LIST)).toBe(true); // B knows A's list
			resumed = this.resumeLocalOnly();
			return reconcile.call(this);
		});
		const b3 = await start(host, id, spaceId, "B", b2.vault, b2.store);
		spy.mockRestore();
		expect(await resumed).toBe(1);
		await eventually(async () => (await text(b3.vault, LIST)) === FRESH, 5000, "B has A's list");
		await settled(a, b3);
		expect(await text(a.vault, LIST)).toBe(FRESH);
		expect(backedUp(b3, LIST)).toContain(FULL);
		expect(await b3.engine.keptAfterDelete()).toEqual([]);
	});

	it("imports a settings file written after its delete as a new file, on start", async () => {
		const { files, a, b } = await incident(true);
		// Not kept: it was written after the delete, so A syncs it like any new settings file, and B
		// (which kept its older copy) takes it, keeping its own as a safety copy.
		expect(await a.engine.keptAfterDelete()).toEqual([]);
		expect(isLive(a, LIST)).toBe(true);
		await eventually(async () => (await text(b.vault, LIST)) === FRESH, 8000, "B has A's list");
		await settled(a, b);
		expect(backedUp(b, LIST)).toContain(files[LIST]);
		expect(await b.engine.keptAfterDelete()).not.toContain(LIST);
		expect(await text(a.vault, LIST)).toBe(FRESH);
	});

	it("takes a settings file renamed onto a kept path on another device, keeping the kept one as a safety copy", async () => {
		const { host, id, spaceId } = await setupHost();
		const OLD = ".obsidian/snippets/old.css";
		const KEPT = ".obsidian/snippets/kept.css";
		const va = new MemoryVault();
		seed(va, { [OLD]: "old{}", [KEPT]: "kept{}" });
		const a = await start(host, id, spaceId, "A", va);
		const b = await start(host, id, spaceId, "B");
		await eventually(() => b.vault.files.has(OLD) && b.vault.files.has(KEPT), 5000, "B has the snippets");
		await converged(a, b);
		await stop(b);
		await a.vault.remove(KEPT);
		await eventually(() => !isLive(a, KEPT) && a.engine.currentStatus().unsent === 0, 5000, "A deleted it");
		await forgetSynced(b, spaceId, KEPT);
		const b2 = await start(host, id, spaceId, "B", b.vault, b.store);
		await settled(a, b2);
		expect(await b2.engine.keptAfterDelete()).toEqual([KEPT]);

		await a.vault.rename(OLD, KEPT);
		await eventually(async () => (await text(b2.vault, KEPT)) === "old{}" && !b2.vault.files.has(OLD), 5000, "the rename reaches B");
		await settled(a, b2);
		expect(backedUp(b2, KEPT)).toContain("kept{}");
		expect([...b2.vault.files.keys()].filter((p) => p.startsWith(".obsidian/")).sort()).toEqual([KEPT]);
		expect(await b2.engine.keptAfterDelete()).toEqual([]);
	});
});
