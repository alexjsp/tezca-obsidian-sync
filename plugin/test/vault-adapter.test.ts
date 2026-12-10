// The Obsidian vault adapter's config-folder scan, against a fake Obsidian file system.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { VaultEvent } from "../src/core/vault";
import { ObsidianVault } from "../src/obsidian/vault-adapter";

/** A fake raw adapter over a flat file map (path → mtime), with injectable failures. */
function fakeApp() {
	const files = new Map<string, number>([
		[".obsidian/app.json", 1],
		[".obsidian/plugins/p/data.json", 1],
		[".obsidian/plugins/p/main.js", 1],
	]);
	const folders = new Set([".obsidian", ".obsidian/plugins", ".obsidian/plugins/p"]);
	const failList = new Set<string>();
	const failStat = new Set<string>();
	const children = (dir: string, of: Iterable<string>) => [...of].filter((p) => p.startsWith(dir + "/") && !p.slice(dir.length + 1).includes("/"));
	const adapter = {
		list: async (dir: string) => {
			if (failList.has(dir)) throw new Error(`EIO: ${dir}`);
			if (!folders.has(dir)) throw new Error(`ENOENT: ${dir}`);
			return { files: children(dir, files.keys()), folders: children(dir, folders) };
		},
		stat: async (p: string) => {
			if (failStat.has(p)) throw new Error(`EBUSY: ${p}`);
			if (files.has(p)) return { type: "file", mtime: files.get(p)!, ctime: 0, size: 1 };
			return folders.has(p) ? { type: "folder", mtime: 0, ctime: 0, size: 0 } : null;
		},
		exists: async (p: string) => files.has(p) || folders.has(p),
	};
	const app = {
		vault: {
			configDir: ".obsidian",
			adapter,
			getAllLoadedFiles: () => [],
			on: () => ({}),
			offref: () => undefined,
		},
	} as unknown as App;
	return { app, files, folders, failList, failStat };
}

async function scan(v: ObsidianVault, quiet = false): Promise<VaultEvent[]> {
	const events: VaultEvent[] = [];
	(v as unknown as { configListeners: Set<(e: VaultEvent) => void> }).configListeners.add((e) => events.push(e));
	await (v as unknown as { scanConfig(q: boolean): Promise<void> }).scanConfig(quiet);
	return events;
}

afterEach(() => vi.restoreAllMocks());

describe("config folder scan", () => {
	it("a folder that can't be listed doesn't make its files look deleted", async () => {
		const fs = fakeApp();
		const v = new ObsidianVault(fs.app, true);
		await scan(v, true);
		fs.failList.add(".obsidian/plugins/p");
		expect(await scan(v)).toEqual([]);
		// Once it can be listed again, real changes come through.
		fs.failList.clear();
		fs.files.delete(".obsidian/plugins/p/main.js");
		expect(await scan(v)).toEqual([{ type: "delete", path: ".obsidian/plugins/p/main.js", kind: "file" }]);
	});

	it("the vault listing marks a config folder it can't list, and still lists the rest", async () => {
		const fs = fakeApp();
		const v = new ObsidianVault(fs.app, true);
		fs.failList.add(".obsidian/plugins/p");
		const items = await v.list();
		expect(items).toContainEqual({ path: ".obsidian/plugins/p", kind: "folder", unlisted: true });
		expect(items).toContainEqual({ path: ".obsidian/app.json", kind: "file" });
		expect(items.some((i) => i.path.startsWith(".obsidian/plugins/p/"))).toBe(false);
	});

	it("a file that can't be stat'ed is unchanged, not deleted", async () => {
		const fs = fakeApp();
		const v = new ObsidianVault(fs.app, true);
		await scan(v, true);
		fs.failStat.add(".obsidian/app.json");
		expect(await scan(v)).toEqual([]);
		fs.failStat.clear();
		expect(await scan(v)).toEqual([]);
	});

	it("several files missing from one listing are only deleted if a second listing agrees", async () => {
		const fs = fakeApp();
		const v = new ObsidianVault(fs.app, true);
		await scan(v, true);
		// A listing that comes back short for a moment: the files are there again when it looks again.
		const gone = [".obsidian/plugins/p/data.json", ".obsidian/plugins/p/main.js"];
		for (const p of gone) fs.files.delete(p);
		const events = scan(v);
		setTimeout(() => gone.forEach((p) => fs.files.set(p, 1)), 200);
		expect(await events).toEqual([]);
		// Really deleted: both listings agree.
		for (const p of gone) fs.files.delete(p);
		expect((await scan(v)).map((e) => `${e.type} ${e.path}`).sort()).toEqual(gone.map((p) => `delete ${p}`));
	});

	it("a file missing from the first listing but deleted for real by the second is reported by the next scan", async () => {
		const fs = fakeApp();
		const v = new ObsidianVault(fs.app, true);
		await scan(v, true);
		fs.files.delete(".obsidian/plugins/p/data.json");
		fs.files.delete(".obsidian/plugins/p/main.js");
		const events = scan(v);
		setTimeout(() => {
			fs.files.set(".obsidian/plugins/p/data.json", 1);
			fs.files.delete(".obsidian/app.json"); // gone only by the second listing
		}, 200);
		expect((await events).map((e) => `${e.type} ${e.path}`)).toEqual(["delete .obsidian/plugins/p/main.js"]);
		expect((await scan(v)).map((e) => `${e.type} ${e.path}`)).toEqual(["delete .obsidian/app.json"]);
	});

	it("knows which community plugins Obsidian has installed, when it can tell", () => {
		const fs = fakeApp();
		expect(new ObsidianVault(fs.app, true).installedPlugins()).toBeNull();
		(fs.app as unknown as { plugins: unknown }).plugins = { manifests: { dataview: {}, calendar: {} } };
		expect(new ObsidianVault(fs.app, true).installedPlugins()).toEqual(["dataview", "calendar"]);
	});

	it("a folder removed during the scan is gone, with its files", async () => {
		const fs = fakeApp();
		const v = new ObsidianVault(fs.app, true);
		await scan(v, true);
		// Removed between listing .obsidian/plugins and listing the folder itself.
		const list = fs.app.vault.adapter.list.bind(fs.app.vault.adapter);
		vi.spyOn(fs.app.vault.adapter, "list").mockImplementation(async (dir: string) => {
			const r = await list(dir);
			if (dir === ".obsidian/plugins") {
				for (const p of [".obsidian/plugins/p/data.json", ".obsidian/plugins/p/main.js"]) fs.files.delete(p);
				fs.folders.delete(".obsidian/plugins/p");
			}
			return r;
		});
		const events = await scan(v);
		expect(events.map((e) => `${e.type} ${e.path}`).sort()).toEqual(["delete .obsidian/plugins/p/data.json", "delete .obsidian/plugins/p/main.js"]);
	});
});
