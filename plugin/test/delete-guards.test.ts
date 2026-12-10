// Delete guards: many files going missing at once is held until the person confirms, on the device
// it happened on and on the devices it would reach; a plugin's code only goes with the plugin.
import { afterEach, describe, expect, it } from "vitest";
import type { ConfigCategories } from "../src/core/config-sync";
import type { Identity } from "../src/core/crypto";
import { SyncEngine } from "../src/core/engine";
import type { DeleteGuards, MirrorNotice } from "../src/core/mirror";
import { MemoryStore } from "../src/core/store";
import { MemoryVault } from "../src/core/vault";
import type { MockHost } from "./mock-host";
import { eventually, setupHost } from "./helpers";

const ALL: ConfigCategories = { core: true, appearance: true, hotkeys: true, plugins: true, pluginCode: true };
/** A version from before the delete guards: every delete made goes straight out. */
const OLD: Partial<DeleteGuards> = { maxFiles: Infinity, maxSettings: Infinity, settingsMajorityMin: Infinity, keepPluginCode: false };
const PLUGINS = ["dataview", "calendar", "templater", "kanban", "excalidraw", "tasks"];

interface Device {
	name: string;
	vault: MemoryVault;
	store: MemoryStore;
	engine: SyncEngine;
	notices: MirrorNotice[];
}

let devices: Device[] = [];
afterEach(async () => {
	await Promise.all(devices.map((d) => d.engine.stop()));
	devices = [];
});

async function start(host: MockHost, id: Identity, spaceId: string, name: string, guards: Partial<DeleteGuards> = {}, vault = new MemoryVault(), store = new MemoryStore()): Promise<Device> {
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
		config: { dir: ".obsidian", categories: ALL, ownPluginId: "tezca-sync" },
		deleteGuards: guards,
	});
	const notices: MirrorNotice[] = [];
	engine.notices.on((n) => notices.push(n));
	await engine.start();
	const d = { name, vault, store, engine, notices };
	devices.push(d);
	return d;
}

async function stop(d: Device) {
	await d.engine.stop();
	devices = devices.filter((x) => x !== d);
}

/** A settings folder like the one in the incident: plugins with code and settings, a theme, a snippet. */
function settingsFolder(): Record<string, string> {
	const out: Record<string, string> = {
		".obsidian/app.json": '{"spellcheck":true}',
		".obsidian/appearance.json": '{"cssTheme":"Things","enabledCssSnippets":["wide"]}',
		".obsidian/hotkeys.json": '{"editor:toggle-bold":[]}',
		".obsidian/community-plugins.json": JSON.stringify(PLUGINS),
		".obsidian/themes/Things/manifest.json": '{"name":"Things"}',
		".obsidian/themes/Things/theme.css": "body{color:red}",
		".obsidian/snippets/wide.css": ".markdown-preview-view{max-width:none}",
	};
	for (const id of PLUGINS) {
		out[`.obsidian/plugins/${id}/main.js`] = `module.exports = "${id}";`;
		out[`.obsidian/plugins/${id}/manifest.json`] = `{"id":"${id}"}`;
		out[`.obsidian/plugins/${id}/styles.css`] = `.${id}{}`;
		out[`.obsidian/plugins/${id}/data.json`] = `{"${id}":1}`;
	}
	return out;
}

function notes(folder: string, n: number): Record<string, string> {
	const out: Record<string, string> = {};
	for (let i = 0; i < n; i++) out[`${folder}/Note ${i}.md`] = `note ${i}\n`;
	return out;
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

/** Does the device have exactly these files, with these contents? */
async function has(d: Device, files: Record<string, string>): Promise<boolean> {
	for (const [p, c] of Object.entries(files)) if ((await text(d.vault, p)) !== c) return false;
	return true;
}

async function hasNone(d: Device, paths: string[]): Promise<boolean> {
	for (const p of paths) if (await d.vault.exists(p)) return false;
	return true;
}

const live = (d: Device, p: string) => d.engine.mirror!.index.live().some((e) => e.path === p);
const tombstones = (d: Device) => d.engine.mirror!.index.all().filter((e) => e.deleted && e.kind !== "folder").length;

/** Two devices with the same files, in sync. */
async function pair(files: Record<string, string>, guardsA: Partial<DeleteGuards> = {}) {
	const { host, id, spaceId } = await setupHost();
	const va = new MemoryVault();
	seed(va, files);
	const a = await start(host, id, spaceId, "A", guardsA, va);
	const b = await start(host, id, spaceId, "B");
	await eventually(() => has(b, files), 8000, "B has everything");
	for (const d of [a, b]) await d.engine.idle();
	return { host, id, spaceId, a, b };
}

/** Delete files on a device in one go, as a scan or a folder delete reports them. */
async function removeAll(d: Device, paths: string[]) {
	for (const p of paths) await d.vault.remove(p);
}

/** Let the devices finish what they're doing, and a little more (anything that would follow). */
async function settle(...ds: Device[]) {
	await new Promise((r) => setTimeout(r, 300));
	for (const d of ds) await d.engine.idle();
}

describe("a mass delete made on this device", () => {
	it("the 3 Dec incident: the settings folder vanishing in one scan deletes nothing anywhere, and can be restored", async () => {
		const files = settingsFolder();
		const paths = Object.keys(files);
		const { a, b } = await pair(files);
		await removeAll(a, paths);
		await eventually(() => a.engine.currentStatus().paused, 5000, "A paused");
		await settle(a, b);
		expect(a.notices.some((n) => n.kind === "brake" && n.message.includes("were deleted on this device at once"))).toBe(true);
		// Nothing was deleted from the index, so nothing anywhere else.
		expect(tombstones(a)).toBe(0);
		expect(await has(b, files)).toBe(true);
		expect(b.engine.currentStatus().heldDeletes).toBe(0);
		// The plugins are still listed nowhere A can read, so their code was put straight back.
		for (const id of PLUGINS) expect(await text(a.vault, `.obsidian/plugins/${id}/main.js`)).toBe(files[`.obsidian/plugins/${id}/main.js`]);

		a.engine.restoreMissing();
		expect(a.engine.currentStatus().paused).toBe(false);
		await eventually(() => has(a, files), 8000, "A has its settings back");
		await settle(a, b);
		expect(tombstones(a)).toBe(0);
		expect(await has(b, files)).toBe(true);
	});

	it("the settings folder missing when Tezca starts is held too, however big the vault", async () => {
		const files = settingsFolder();
		const paths = Object.keys(files);
		const { host, id, spaceId, a, b } = await pair({ ...files, ...notes("Notes", 200) });
		await stop(a);
		for (const p of paths) a.vault.files.delete(p);
		const a2 = await start(host, id, spaceId, "A", {}, a.vault, a.store);
		await settle(a2, b);
		expect(a2.engine.currentStatus().paused).toBe(true);
		expect(tombstones(a2)).toBe(0);
		expect(await has(b, files)).toBe(true);
	});

	it("a deliberate delete of a big folder of notes is applied everywhere after one confirmation", async () => {
		const files = notes("Archive", 60);
		const paths = Object.keys(files);
		const { a, b } = await pair({ ...files, "Keep.md": "keep\n" });
		await removeAll(a, paths);
		await a.vault.remove("Archive");
		await eventually(() => a.engine.currentStatus().paused, 5000, "A paused");
		await settle(a, b);
		expect(await has(b, files)).toBe(true);

		await a.engine.forceReconcile();
		expect(a.engine.currentStatus().paused).toBe(false);
		await eventually(() => hasNone(b, paths), 8000, "B deleted them");
		await settle(a, b);
		// B didn't ask again: the deletes were confirmed on A.
		expect(b.engine.currentStatus().heldDeletes).toBe(0);
		expect(b.notices.some((n) => n.kind === "held-deletes")).toBe(false);
		expect(b.vault.folders.has("Archive")).toBe(false);
		expect(a.vault.folders.has("Archive")).toBe(false);
		expect(await text(b.vault, "Keep.md")).toBe("keep\n");
	});

	it("an ordinary folder of notes is deleted everywhere without asking", async () => {
		const files = notes("Old", 30);
		const paths = Object.keys(files);
		const { a, b } = await pair(files);
		await removeAll(a, paths);
		await a.vault.remove("Old");
		await eventually(() => hasNone(b, paths), 8000, "B deleted them");
		await settle(a, b);
		expect(a.engine.currentStatus().paused).toBe(false);
		expect(b.engine.currentStatus().heldDeletes).toBe(0);
		expect(b.vault.folders.has("Old")).toBe(false);
	});

	it("a listing that misses the settings files for a moment deletes nothing", async () => {
		const files = settingsFolder();
		const { a, b } = await pair(files);
		await removeAll(a, Object.keys(files));
		await new Promise((r) => setTimeout(r, 200));
		for (const [p, c] of Object.entries(files)) await a.vault.write(p, c);
		await settle(a, b);
		await new Promise((r) => setTimeout(r, 1200)); // past the delete window
		await settle(a, b);
		expect(a.engine.currentStatus().paused).toBe(false);
		expect(a.notices.filter((n) => n.kind === "brake")).toEqual([]);
		expect(tombstones(a)).toBe(0);
		expect(await has(a, files)).toBe(true);
		expect(await has(b, files)).toBe(true);
	});
});

describe("a plugin's code", () => {
	const plugin = (id: string) => ["main.js", "manifest.json", "styles.css", "data.json"].map((f) => `.obsidian/plugins/${id}/${f}`);

	it("goes everywhere when the plugin is uninstalled", async () => {
		const files = settingsFolder();
		const { a, b } = await pair(files);
		await a.vault.write(".obsidian/community-plugins.json", JSON.stringify(PLUGINS.filter((p) => p !== "dataview")));
		await removeAll(a, plugin("dataview"));
		await eventually(() => hasNone(b, plugin("dataview")), 8000, "B uninstalled it too");
		await settle(a, b);
		expect(await hasNone(a, plugin("dataview"))).toBe(true);
		expect(await text(b.vault, ".obsidian/community-plugins.json")).toBe(JSON.stringify(PLUGINS.filter((p) => p !== "dataview")));
		for (const d of [a, b]) expect(d.engine.currentStatus()).toMatchObject({ paused: false, heldDeletes: 0 });
	});

	it("that goes missing while its plugin is still installed is put back, not deleted everywhere", async () => {
		const files = settingsFolder();
		const { a, b } = await pair(files);
		const main = ".obsidian/plugins/dataview/main.js";
		await a.vault.remove(main);
		await a.vault.remove(".obsidian/plugins/dataview/styles.css");
		await eventually(async () => (await text(a.vault, main)) === files[main], 8000, "A has it back");
		await settle(a, b);
		expect(await has(a, files)).toBe(true);
		expect(await has(b, files)).toBe(true);
		expect(live(a, main)).toBe(true);
	});

	it("goes by the app's own list of installed plugins when the vault can tell", async () => {
		const files = settingsFolder();
		const { a, b } = await pair(files);
		const main = ".obsidian/plugins/dataview/main.js";
		// Disabled (not in community-plugins.json) but still installed: its code going missing is a glitch.
		a.vault.installed = [...PLUGINS];
		await a.vault.write(".obsidian/community-plugins.json", JSON.stringify(PLUGINS.filter((p) => p !== "dataview")));
		await a.vault.remove(main);
		await eventually(async () => (await text(a.vault, main)) === files[main], 8000, "A has it back");
		await settle(a, b);
		expect(await text(b.vault, main)).toBe(files[main]);
		// Uninstalled: the app no longer lists it.
		a.vault.installed = PLUGINS.filter((p) => p !== "dataview");
		await removeAll(a, plugin("dataview"));
		await eventually(() => hasNone(b, plugin("dataview")), 8000, "B uninstalled it too");
	});
});

describe("a mass delete from another device", () => {
	it("from a device without the guards (the 3 Dec incident) is held; keeping the copies brings the files back everywhere", async () => {
		const files = settingsFolder();
		const paths = Object.keys(files);
		const { a, b } = await pair(files, OLD);
		await removeAll(a, paths);
		await eventually(() => b.engine.currentStatus().heldDeletes === paths.length, 8000, "B holds the deletes");
		await settle(a, b);
		expect(await has(b, files)).toBe(true);
		expect(b.engine.currentStatus().paused).toBe(false);
		expect(b.notices.some((n) => n.kind === "held-deletes" && n.message.includes("were deleted on another device at once"))).toBe(true);
		expect(await hasNone(a, paths)).toBe(true);

		expect(await b.engine.keepHeldFiles()).toBe(paths.length);
		expect(b.engine.currentStatus().heldDeletes).toBe(0);
		await eventually(() => has(a, files), 8000, "A has its settings back");
		await settle(a, b);
		await new Promise((r) => setTimeout(r, 1200)); // nothing bounces back and forth
		await settle(a, b);
		expect(await has(a, files)).toBe(true);
		expect(await has(b, files)).toBe(true);
		for (const d of [a, b]) {
			for (const p of paths) expect(live(d, p)).toBe(true);
			expect(d.engine.currentStatus()).toMatchObject({ paused: false, heldDeletes: 0 });
		}
	});

	it("is applied here once confirmed", async () => {
		const files = notes("Gone", 60);
		const paths = Object.keys(files);
		const { a, b } = await pair(files, OLD);
		await removeAll(a, paths);
		await eventually(() => b.engine.currentStatus().heldDeletes === paths.length, 8000, "B holds the deletes");
		expect(await has(b, files)).toBe(true);
		await b.engine.applyHeldDeletes();
		expect(b.engine.currentStatus().heldDeletes).toBe(0);
		await settle(a, b);
		expect(await hasNone(b, paths)).toBe(true);
		expect(tombstones(b)).toBe(paths.length);
	});

	it("is held when this device starts after it happened", async () => {
		const files = settingsFolder();
		const paths = Object.keys(files);
		const { host, id, spaceId, a, b } = await pair(files, OLD);
		await stop(b);
		await removeAll(a, paths);
		await eventually(() => tombstones(a) === paths.length && a.engine.currentStatus().unsent === 0, 8000, "A deleted them");
		const b2 = await start(host, id, spaceId, "B", {}, b.vault, b.store);
		await settle(a, b2);
		expect(b2.engine.currentStatus().heldDeletes).toBe(paths.length);
		expect(await has(b2, files)).toBe(true);
	});

	it("made one by one over a while is applied as it comes", async () => {
		const files = notes("Old", 60);
		const paths = Object.keys(files);
		const { host, id, spaceId, a, b } = await pair(files);
		await stop(b);
		// Deleted in batches small enough not to ask, recorded well apart (not a mass delete).
		const t0 = Date.now();
		for (let i = 0; i < paths.length; i += 20) {
			const batch = paths.slice(i, i + 20);
			await removeAll(a, batch);
			await eventually(() => batch.every((p) => !live(a, p)), 5000, "A deleted a batch");
			const index = a.engine.mirror!.index;
			for (const e of index.all()) if (e.deleted && batch.includes(e.path)) index.files.get(e.id)!.set("mtime", t0 - (3 - i / 20) * 3_600_000);
		}
		await eventually(() => a.engine.currentStatus().unsent === 0, 5000, "A sent them");
		const b2 = await start(host, id, spaceId, "B", {}, b.vault, b.store);
		await eventually(() => hasNone(b2, paths), 8000, "B deleted them");
		expect(b2.engine.currentStatus().heldDeletes).toBe(0);
	});
});

describe("deletes waiting to be applied", () => {
	it("a note deleted and another made at its path straight away are two notes, not one edited", async () => {
		const { a, b } = await pair({ "x.md": "old note\n" });
		const old = a.engine.mirror!.index.live().find((e) => e.path === "x.md")!.id;
		await a.vault.remove("x.md");
		await a.vault.write("x.md", "a different note\n");
		await eventually(async () => (await text(b.vault, "x.md")) === "a different note\n", 8000, "B has the new note");
		await settle(a, b);
		expect(a.engine.mirror!.index.get(old)?.deleted).toBe(true);
		expect(live(a, "x.md")).toBe(true);
	});

	it("deleting a file whose delete from another device isn't applied yet doesn't delete what replaced it there", async () => {
		const { a, b } = await pair({ "x.md": "old note\n" });
		await a.vault.remove("x.md");
		await a.vault.write("x.md", "a different note\n");
		// B has heard of both, but still has the old file (the delete waits for the delete window).
		await eventually(() => tombstones(b) === 1 && live(b, "x.md"), 8000, "B heard");
		expect(await text(b.vault, "x.md")).toBe("old note\n");
		await b.vault.remove("x.md");
		await eventually(async () => (await text(b.vault, "x.md")) === "a different note\n", 8000, "B has the new note");
		await settle(a, b);
		expect(await text(a.vault, "x.md")).toBe("a different note\n");
		expect(live(a, "x.md")).toBe(true);
	});
});
