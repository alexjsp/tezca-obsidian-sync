// The Obsidian vault adapter's config-folder scan, against a fake Obsidian file system.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { VaultEvent } from "../src/core/vault";
import { ObsidianVault } from "../src/obsidian/vault-adapter";

/** A fake raw adapter over a flat file map (path → mtime), with injectable failures and op counts. */
function fakeApp() {
	const files = new Map<string, number>([
		[".obsidian/app.json", 1],
		[".obsidian/plugins/p/data.json", 1],
		[".obsidian/plugins/p/main.js", 1],
	]);
	const folders = new Set([".obsidian", ".obsidian/plugins", ".obsidian/plugins/p"]);
	const failList = new Set<string>();
	const failStat = new Set<string>();
	const ops = { list: 0, stat: 0 };
	const rawListeners: ((path: string) => void)[] = [];
	const children = (dir: string, of: Iterable<string>) => [...of].filter((p) => p.startsWith(dir + "/") && !p.slice(dir.length + 1).includes("/"));
	const adapter = {
		list: async (dir: string) => {
			ops.list++;
			if (failList.has(dir)) throw new Error(`EIO: ${dir}`);
			if (!folders.has(dir)) throw new Error(`ENOENT: ${dir}`);
			return { files: children(dir, files.keys()), folders: children(dir, folders) };
		},
		stat: async (p: string) => {
			ops.stat++;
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
			on: (name: string, cb: (path: string) => void) => {
				if (name === "raw") rawListeners.push(cb);
				return { name, cb };
			},
			offref: (ref: { cb: (path: string) => void }) => {
				const i = rawListeners.indexOf(ref.cb);
				if (i >= 0) rawListeners.splice(i, 1);
			},
		},
	} as unknown as App;
	/** Obsidian's watcher reporting a change at `path`. */
	const raw = (path: string) => rawListeners.forEach((cb) => cb(path));
	return { app, files, folders, failList, failStat, ops, raw };
}

async function scan(v: ObsidianVault, quiet = false): Promise<VaultEvent[]> {
	const events: VaultEvent[] = [];
	(v as unknown as { configListeners: Set<(e: VaultEvent) => void> }).configListeners.add((e) => events.push(e));
	await (v as unknown as { scanConfig(q: boolean): Promise<void> }).scanConfig(quiet);
	return events;
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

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

describe("config folder watch", () => {
	/** A vault watching its config folder, with fake timers and a window that can be focused. */
	async function watching(watched: boolean) {
		vi.useFakeTimers();
		const focus = new EventTarget();
		vi.stubGlobal("window", {
			setTimeout,
			clearTimeout,
			setInterval,
			clearInterval,
			addEventListener: focus.addEventListener.bind(focus),
			removeEventListener: focus.removeEventListener.bind(focus),
		});
		const fs = fakeApp();
		// Plenty of files, like a plugin that ships thousands of images.
		fs.folders.add(".obsidian/emoji");
		for (let i = 0; i < 100; i++) fs.files.set(`.obsidian/emoji/${i}.png`, 1);
		const v = new ObsidianVault(fs.app, true, watched);
		const events: string[] = [];
		const stop = v.onEvent((e) => events.push(`${e.type} ${e.path}`));
		await vi.advanceTimersByTimeAsync(0); // the first (quiet) scan
		fs.ops.list = fs.ops.stat = 0;
		return { fs, events, stop, focus: () => focus.dispatchEvent(new Event("focus")) };
	}

	it("a change Obsidian reports rescans only that path", async () => {
		const { fs, events, stop } = await watching(true);
		fs.files.set(".obsidian/app.json", 2);
		fs.raw(".obsidian/app.json");
		await vi.advanceTimersByTimeAsync(600);
		expect(events).toEqual(["modify .obsidian/app.json"]);
		expect(fs.ops).toEqual({ list: 0, stat: 1 });
		stop();
	});

	it("a folder Obsidian reports as changed is rescanned with its files, and nothing else", async () => {
		const { fs, events, stop } = await watching(true);
		fs.folders.add(".obsidian/plugins/q");
		fs.files.set(".obsidian/plugins/q/main.js", 1);
		fs.files.set(".obsidian/plugins/p/data.json", 2);
		fs.raw(".obsidian/plugins/q");
		fs.raw(".obsidian/plugins/p/data.json");
		await vi.advanceTimersByTimeAsync(600);
		expect(events.sort()).toEqual(["create .obsidian/plugins/q/main.js", "modify .obsidian/plugins/p/data.json"]);
		expect(fs.ops.stat).toBeLessThan(5);
		stop();
	});

	it("files deleted under a reported folder are deleted once a second listing agrees", async () => {
		const { fs, events, stop } = await watching(true);
		for (const p of [".obsidian/plugins/p/data.json", ".obsidian/plugins/p/main.js"]) fs.files.delete(p);
		fs.folders.delete(".obsidian/plugins/p");
		fs.raw(".obsidian/plugins/p");
		await vi.advanceTimersByTimeAsync(2500);
		expect(events.sort()).toEqual(["delete .obsidian/plugins/p/data.json", "delete .obsidian/plugins/p/main.js"]);
		stop();
	});

	it("changes inside node_modules or .git aren't scanned", async () => {
		const { fs, events, stop } = await watching(true);
		fs.raw(".obsidian/plugins/p/node_modules/x/index.js");
		fs.raw(".obsidian/plugins/p/.git/index");
		await vi.advanceTimersByTimeAsync(600);
		expect(events).toEqual([]);
		expect(fs.ops).toEqual({ list: 0, stat: 0 });
		stop();
	});

	it("a change in a folder that can't be listed is looked at again later", async () => {
		const { fs, events, stop } = await watching(true);
		fs.files.set(".obsidian/plugins/p/data.json", 2);
		fs.failList.add(".obsidian/plugins/p");
		fs.raw(".obsidian/plugins/p");
		await vi.advanceTimersByTimeAsync(600);
		expect(events).toEqual([]);
		fs.failList.clear();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(events).toEqual(["modify .obsidian/plugins/p/data.json"]);
		stop();
	});

	it("with a watcher, an idle vault doesn't scan, and coming to the front scans at most every few minutes", async () => {
		const { fs, events, stop, focus } = await watching(true);
		await vi.advanceTimersByTimeAsync(60 * 60_000);
		expect(fs.ops).toEqual({ list: 0, stat: 0 });
		// A change the watcher missed is found when Obsidian comes back to the front.
		fs.files.set(".obsidian/app.json", 2);
		focus();
		await vi.advanceTimersByTimeAsync(0);
		expect(events).toEqual(["modify .obsidian/app.json"]);
		fs.ops.list = fs.ops.stat = 0;
		focus();
		await vi.advanceTimersByTimeAsync(0);
		expect(fs.ops).toEqual({ list: 0, stat: 0 });
		stop();
	});

	it("without a watcher, the whole config folder is scanned periodically", async () => {
		const { fs, events, stop } = await watching(false);
		fs.files.set(".obsidian/app.json", 2);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(events).toEqual(["modify .obsidian/app.json"]);
		stop();
		fs.ops.list = fs.ops.stat = 0;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(fs.ops).toEqual({ list: 0, stat: 0 });
	});
});
