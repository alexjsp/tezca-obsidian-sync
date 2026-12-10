// Files deleted on another device that this device kept (local-only), and syncing them again.
import { afterEach, describe, expect, it } from "vitest";
import { NO_CONFIG, type ConfigCategories } from "../src/core/config-sync";
import type { Identity } from "../src/core/crypto";
import { SyncEngine } from "../src/core/engine";
import type { MirrorNotice } from "../src/core/mirror";
import { MemoryStore } from "../src/core/store";
import { MemoryVault } from "../src/core/vault";
import type { MockHost } from "./mock-host";
import { converged, eventually, setupHost, type Client } from "./helpers";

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
		for (const p of paths) await a.vault.remove(p);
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
