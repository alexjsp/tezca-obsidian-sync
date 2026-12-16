// VaultAdapter backed by Obsidian's Vault API.
import { TFile, TFolder, normalizePath, type App, type EventRef, type Stat, type TAbstractFile } from "obsidian";
import { BACKUP_DIR, backupPath, type VaultAdapter, type VaultEvent, type VaultItem } from "../core/vault";
import { log } from "../core/util";

/** A config-folder scan missing at least this many files it saw before is checked again… */
const RECHECK_MISSING = 2;
/** …after this long: only files missing from both listings count as deleted. */
const RECHECK_MS = 1500;
/** Folders inside the config folder that are never synced. */
const IGNORED = /\/(node_modules|\.git)(\/|$)/;
/** A changed folder that couldn't be listed is scanned again after this long. */
const RETRY_MS = 10_000;
/** More changed paths than this at once and the whole config folder is scanned instead. */
const MAX_SCOPED = 200;
/** Without a file watcher (mobile), the config folder is scanned this often… */
const UNWATCHED_SCAN_MS = 30_000;
/** …and with one, fully only when Obsidian comes to the front, at most this often. */
const FOCUS_SCAN_MS = 5 * 60_000;

/** The topmost of `paths`: none of them inside another, the config folder itself covering all. */
function scanRoots(configDir: string, paths: Iterable<string>): string[] {
	const sorted = [...new Set(paths)].sort();
	if (sorted.includes(configDir)) return [configDir];
	const out: string[] = [];
	for (const p of sorted) if (!out.some((r) => p.startsWith(r + "/"))) out.push(p);
	return out;
}

export class ObsidianVault implements VaultAdapter {
	/** Seen state of config-folder files, for turning raw events and scans into create/modify/delete. */
	private configSeen = new Map<string, number>(); // path → mtime

	/**
	 * @param syncConfig include the config folder (.obsidian) in list() and events.
	 * @param watched Obsidian reports file system changes as "raw" events (desktop, not mobile).
	 */
	constructor(
		private readonly app: App,
		private readonly syncConfig = false,
		private readonly watched = false,
	) {}

	private get vault() {
		return this.app.vault;
	}

	private get adapter() {
		return this.app.vault.adapter;
	}

	/** Is this a path inside the config folder (not in Obsidian's file index; uses the raw adapter)? */
	private isConfig(path: string): boolean {
		const dir = this.vault.configDir;
		return path === dir || path.startsWith(dir + "/");
	}

	/**
	 * Everything in the config folder. A folder that is still there but can't be listed comes back
	 * marked `unlisted`: leaving it out would make its files look deleted (and the deletes would
	 * reach every device).
	 */
	private async listConfig(dir = this.vault.configDir, out: VaultItem[] = []): Promise<VaultItem[]> {
		let listed: { files: string[]; folders: string[] };
		try {
			listed = await this.adapter.list(dir);
		} catch (e) {
			// Removed since its parent was listed: it is simply gone.
			if (!(await this.adapter.exists(dir).catch(() => true))) return out;
			log.warn(`couldn't list ${dir}`, e);
			out.push({ path: dir, kind: "folder", unlisted: true });
			return out;
		}
		for (const f of listed.files) out.push({ path: f, kind: "file" });
		for (const d of listed.folders) {
			if (IGNORED.test(d)) continue;
			out.push({ path: d, kind: "folder" });
			await this.listConfig(d, out);
		}
		return out;
	}

	async list(): Promise<VaultItem[]> {
		const out: VaultItem[] = [];
		for (const f of this.vault.getAllLoadedFiles()) {
			if (f.path === "/" || f.path === "") continue;
			out.push({ path: f.path, kind: f instanceof TFolder ? "folder" : "file" });
		}
		if (this.syncConfig) {
			out.push({ path: this.vault.configDir, kind: "folder" });
			out.push(...(await this.listConfig()));
		}
		return out;
	}

	/**
	 * Run a read; if it fails because the file has gone (deleted by another app before Obsidian's
	 * file list caught up), that's "missing", not an error.
	 */
	private async orMissing<T>(path: string, read: () => Promise<T>): Promise<T | null> {
		try {
			return await read();
		} catch (e) {
			if (!(await this.adapter.exists(normalizePath(path)).catch(() => true))) return null;
			throw e;
		}
	}

	async read(path: string): Promise<string | null> {
		if (this.isConfig(path)) return this.orMissing(path, () => this.adapter.read(path));
		const f = this.vault.getAbstractFileByPath(normalizePath(path));
		if (!(f instanceof TFile)) return null;
		return this.orMissing(path, () => this.vault.read(f));
	}

	async write(path: string, content: string): Promise<void> {
		if (this.isConfig(path)) {
			await this.ensureConfigParent(path);
			await this.adapter.write(path, content);
			await this.noteConfig(path);
			return;
		}
		const p = normalizePath(path);
		const f = this.vault.getAbstractFileByPath(p);
		if (f instanceof TFile) {
			await this.vault.modify(f, content);
			return;
		}
		await this.ensureParent(p);
		await this.vault.create(p, content);
	}

	async readBinary(path: string): Promise<Uint8Array | null> {
		if (this.isConfig(path)) return this.orMissing(path, async () => new Uint8Array(await this.adapter.readBinary(path)));
		const f = this.vault.getAbstractFileByPath(normalizePath(path));
		if (!(f instanceof TFile)) return null;
		return this.orMissing(path, async () => new Uint8Array(await this.vault.readBinary(f)));
	}

	async writeBinary(path: string, data: Uint8Array): Promise<void> {
		const buf = data.slice().buffer;
		if (this.isConfig(path)) {
			await this.ensureConfigParent(path);
			await this.adapter.writeBinary(path, buf);
			await this.noteConfig(path);
			return;
		}
		const p = normalizePath(path);
		const f = this.vault.getAbstractFileByPath(p);
		if (f instanceof TFile) {
			await this.vault.modifyBinary(f, buf);
			return;
		}
		await this.ensureParent(p);
		await this.vault.createBinary(p, buf);
	}

	async size(path: string): Promise<number | null> {
		if (this.isConfig(path)) {
			const st = await this.adapter.stat(path).catch(() => null);
			return st?.type === "file" ? st.size : null;
		}
		const f = this.vault.getAbstractFileByPath(normalizePath(path));
		return f instanceof TFile ? f.stat.size : null;
	}

	async mtime(path: string): Promise<number | null> {
		const st = await this.adapter.stat(normalizePath(path)).catch(() => null);
		return st?.type === "file" ? st.mtime : null;
	}

	async mkdir(path: string): Promise<void> {
		if (this.isConfig(path)) {
			if (!(await this.adapter.exists(path))) await this.adapter.mkdir(path);
			return;
		}
		const p = normalizePath(path);
		if (this.vault.getAbstractFileByPath(p)) return;
		await this.ensureParent(p);
		await this.vault.createFolder(p);
	}

	async remove(path: string): Promise<void> {
		if (this.isConfig(path)) {
			const st = await this.adapter.stat(path);
			if (st?.type === "file") await this.adapter.remove(path);
			else if (st?.type === "folder") await this.adapter.rmdir(path, false);
			this.configSeen.delete(path);
			return;
		}
		const f = this.vault.getAbstractFileByPath(normalizePath(path));
		if (!f) return;
		if (f instanceof TFolder && f.children.length) throw new Error("folder not empty");
		// Respects the user's "deleted files" preference (system trash / .trash / permanent).
		await this.app.fileManager.trashFile(f);
	}

	async rename(from: string, to: string): Promise<void> {
		if (this.isConfig(from) || this.isConfig(to)) {
			await this.ensureConfigParent(to);
			await this.adapter.rename(from, to);
			this.configSeen.delete(from);
			await this.noteConfig(to);
			return;
		}
		const f = this.vault.getAbstractFileByPath(normalizePath(from));
		if (!f) throw new Error(`rename source missing: ${from}`);
		const dest = normalizePath(to);
		await this.ensureParent(dest);
		// vault.rename (not fileManager.renameFile): links were already updated on the originating device.
		await this.vault.rename(f, dest);
	}

	async backup(path: string, data: string | Uint8Array): Promise<void> {
		const p = backupPath(path);
		await this.ensureRawDir(p.slice(0, p.lastIndexOf("/")));
		const readme = `${BACKUP_DIR}/README.txt`;
		if (!(await this.adapter.exists(readme)))
			await this.adapter.write(
				readme,
				"Tezca keeps a copy of a file here before sync overwrites or removes it in a way that loses a lot of it, and before it replaces Obsidian settings files.\nCopies are grouped by date and time and deleted after 30 days. This folder isn't synced.\n",
			);
		if (typeof data === "string") await this.adapter.write(p, data);
		else await this.adapter.writeBinary(p, data.slice().buffer);
	}

	async pruneBackups(maxAgeMs: number): Promise<void> {
		if (!(await this.adapter.exists(BACKUP_DIR))) return;
		const cutoff = new Date(Date.now() - maxAgeMs).toISOString().slice(0, 10);
		const { folders } = await this.adapter.list(BACKUP_DIR);
		for (const f of folders) {
			const day = f.slice(f.lastIndexOf("/") + 1);
			if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < cutoff) await this.adapter.rmdir(f, true);
		}
	}

	private async ensureRawDir(dir: string) {
		const parts = dir.split("/");
		for (let i = 1; i <= parts.length; i++) {
			const d = parts.slice(0, i).join("/");
			if (d && !(await this.adapter.exists(d))) await this.adapter.mkdir(d);
		}
	}

	async exists(path: string): Promise<boolean> {
		if (this.isConfig(path)) return this.adapter.exists(path);
		return this.vault.getAbstractFileByPath(normalizePath(path)) !== null;
	}

	private async ensureConfigParent(path: string) {
		const dir = path.slice(0, path.lastIndexOf("/"));
		if (dir && !(await this.adapter.exists(dir))) await this.adapter.mkdir(dir);
	}

	/** Record a config file's mtime after our own write, so the next scan doesn't report it again. */
	private async noteConfig(path: string) {
		const st = await this.adapter.stat(path).catch(() => null);
		if (st?.type === "file") this.configSeen.set(path, st.mtime);
	}

	/**
	 * Compare config files under `roots` (by default the whole config folder) against what we've
	 * seen; emit create/modify/delete for the differences. Files seen outside `roots` are left alone.
	 * False if part of it couldn't be listed, so nothing was compared.
	 */
	private async scanConfig(quiet = false, roots: string[] = [this.vault.configDir]): Promise<boolean> {
		const inScope = (p: string) => roots.some((r) => p === r || p.startsWith(r + "/"));
		const seen = [...this.configSeen].filter(([p]) => inScope(p));
		let now = await this.configFiles(roots);
		if (!now) return false;
		const missing = (m: Map<string, number>) => seen.filter(([p]) => !m.has(p)).map(([p]) => p);
		if (!quiet && missing(now).length >= RECHECK_MISSING) {
			// Several settings files gone at once is more often a listing that came back short (a
			// phone's storage busy for a moment) than a change, and a delete reaches every device.
			// Look again shortly: a file is only taken as deleted if both listings agree.
			const first = now;
			await new Promise((r) => setTimeout(r, RECHECK_MS));
			now = await this.configFiles(roots);
			if (!now) return false;
			for (const p of missing(now)) if (first.has(p)) now.set(p, this.configSeen.get(p)!); // gone since: next scan says
		}
		const events: VaultEvent[] = [];
		if (!quiet) {
			for (const [p, m] of now) {
				const was = this.configSeen.get(p);
				if (was === undefined) events.push({ type: "create", path: p, kind: "file" });
				else if (was !== m) events.push({ type: "modify", path: p, kind: "file" });
			}
			for (const p of missing(now)) events.push({ type: "delete", path: p, kind: "file" });
		}
		for (const [p] of seen) this.configSeen.delete(p);
		for (const [p, m] of now) this.configSeen.set(p, m);
		// One scan for all subscribers (the engine and every mirror): `configSeen` is shared, so
		// separate scans would each see only the changes the others hadn't consumed yet.
		for (const e of events) for (const cb of this.configListeners) cb(e);
		return true;
	}

	/**
	 * The files under `roots` (each a config file or folder) and their modification times, or null
	 * if part of a folder couldn't be listed.
	 */
	private async configFiles(roots: string[]): Promise<Map<string, number> | null> {
		const now = new Map<string, number>();
		/** Listed but unreadable right now: unchanged as far as we know. */
		const keep = (root: string) => {
			for (const [p, m] of this.configSeen) if (p === root || p.startsWith(root + "/")) now.set(p, m);
		};
		const files: string[] = [];
		for (const root of roots) {
			if (root === this.vault.configDir) {
				const items = await this.listConfig(root);
				// Try again next scan; reporting what couldn't be listed as deleted would delete it everywhere.
				if (items.some((i) => i.unlisted)) return null;
				for (const i of items) if (i.kind === "file") files.push(i.path);
				continue;
			}
			let st: Stat | null;
			try {
				st = await this.adapter.stat(root);
			} catch {
				keep(root);
				continue;
			}
			if (st?.type === "file") now.set(root, st.mtime);
			else if (st?.type === "folder") {
				const items = await this.listConfig(root);
				if (items.some((i) => i.unlisted)) return null;
				for (const i of items) if (i.kind === "file") files.push(i.path);
			}
		}
		for (const path of files) {
			let st: Stat | null;
			try {
				st = await this.adapter.stat(path);
			} catch {
				keep(path);
				continue;
			}
			if (st?.type === "file") now.set(path, st.mtime);
		}
		return now;
	}

	private configListeners = new Set<(e: VaultEvent) => void>();
	private stopConfigWatch: (() => void) | null = null;
	private scanning: Promise<void> | null = null;
	/** Paths waiting to be scanned once the current scan is done; the config folder itself means all of it. */
	private queued = new Set<string>();
	private quietQueued = false;
	private lastFullScan = 0;

	/**
	 * Scan `paths` (by default the whole config folder) after any scan in progress; a quiet scan
	 * only records what's there. Requests made while a scan runs are merged into the next one.
	 */
	private scan(paths: Iterable<string> = [this.vault.configDir], quiet = false): Promise<void> {
		if (quiet) this.quietQueued = true;
		else for (const p of paths) this.queued.add(p);
		this.scanning ??= (async () => {
			try {
				while (this.quietQueued || this.queued.size) {
					if (this.quietQueued) {
						this.quietQueued = false;
						this.lastFullScan = Date.now();
						await this.scanConfig(true);
						continue;
					}
					const roots = scanRoots(this.vault.configDir, this.queued);
					this.queued.clear();
					const full = roots.includes(this.vault.configDir);
					if (full) this.lastFullScan = Date.now();
					// A change in a folder that couldn't be listed: look again shortly (a full scan
					// is retried by the next focus or interval anyway).
					if (!(await this.scanConfig(false, roots)) && !full && this.stopConfigWatch)
						window.setTimeout(() => void (this.stopConfigWatch && this.scan(roots)), RETRY_MS);
				}
			} finally {
				this.scanning = null;
			}
		})();
		return this.scanning;
	}

	/**
	 * Watch the config folder (not in Obsidian's file index) while anyone is subscribed. Where
	 * Obsidian watches the file system (desktop), each change rescans just the path it names: a full
	 * scan stats every file in the folder, thousands with some plugins, and doing that every few
	 * seconds keeps Node's thread pool busy enough to hang Obsidian's file access on macOS. A full
	 * scan then runs only when Obsidian comes back to the front, for anything the watcher missed.
	 * Without a watcher (mobile), the whole folder is scanned periodically.
	 */
	private watchConfig(): () => void {
		void this.scan([], true);
		const pending = new Set<string>();
		let rawTimer: number | null = null;
		// "raw" fires for every filesystem change, including the config folder (not in the public typings).
		const raw = (this.vault as unknown as { on(name: "raw", cb: (path: string) => void): EventRef }).on("raw", (path: string) => {
			if (!this.isConfig(path) || IGNORED.test(path)) return;
			pending.add(path);
			if (rawTimer !== null) window.clearTimeout(rawTimer);
			rawTimer = window.setTimeout(() => {
				rawTimer = null;
				const paths = pending.size > MAX_SCOPED ? undefined : [...pending];
				pending.clear();
				void this.scan(paths);
			}, 500);
		});
		const onFocus = () => {
			if (Date.now() - this.lastFullScan >= FOCUS_SCAN_MS) void this.scan();
		};
		window.addEventListener("focus", onFocus);
		const interval = this.watched ? null : window.setInterval(() => void this.scan(), UNWATCHED_SCAN_MS);
		return () => {
			this.vault.offref(raw);
			window.removeEventListener("focus", onFocus);
			if (interval !== null) window.clearInterval(interval);
			if (rawTimer !== null) window.clearTimeout(rawTimer);
		};
	}

	onEvent(cb: (e: VaultEvent) => void): () => void {
		const kind = (f: TAbstractFile) => (f instanceof TFolder ? "folder" : "file") as "file" | "folder";
		const refs = [
			this.vault.on("create", (f) => cb({ type: "create", path: f.path, kind: kind(f) })),
			this.vault.on("modify", (f) => cb({ type: "modify", path: f.path, kind: kind(f) })),
			this.vault.on("delete", (f) => cb({ type: "delete", path: f.path, kind: kind(f) })),
			this.vault.on("rename", (f, oldPath) => cb({ type: "rename", path: f.path, oldPath, kind: kind(f) })),
		];
		if (!this.syncConfig) return () => refs.forEach((r) => this.vault.offref(r));
		this.configListeners.add(cb);
		if (!this.stopConfigWatch) this.stopConfigWatch = this.watchConfig();
		return () => {
			refs.forEach((r) => this.vault.offref(r));
			this.configListeners.delete(cb);
			if (!this.configListeners.size && this.stopConfigWatch) {
				this.stopConfigWatch();
				this.stopConfigWatch = null;
			}
		};
	}

	installedPlugins(): string[] | null {
		// Obsidian's list of installed community plugins (not in the public typings): updated when a
		// plugin is installed or uninstalled, not when its files go missing.
		const manifests = (this.app as unknown as { plugins?: { manifests?: Record<string, unknown> } }).plugins?.manifests;
		return manifests ? Object.keys(manifests) : null;
	}

	private async ensureParent(path: string) {
		const idx = path.lastIndexOf("/");
		if (idx <= 0) return;
		const dir = path.slice(0, idx);
		if (this.vault.getAbstractFileByPath(dir)) return;
		await this.ensureParent(dir);
		try {
			await this.vault.createFolder(dir);
		} catch {
			/* raced with another create */
		}
	}
}
