// Abstract vault so the sync engine can run against Obsidian, an in-memory FS (tests/sim), etc.

export interface VaultItem {
	path: string;
	kind: "file" | "folder";
	/**
	 * A folder whose contents couldn't be listed just now: what's inside is unknown (not missing),
	 * so nothing in it may be taken as deleted.
	 */
	unlisted?: true;
}

export type VaultEvent =
	| { type: "create" | "modify" | "delete"; path: string; kind: "file" | "folder" }
	| { type: "rename"; path: string; oldPath: string; kind: "file" | "folder" };

export interface VaultAdapter {
	list(): Promise<VaultItem[]>;
	/** File content, or null if it does not exist. */
	read(path: string): Promise<string | null>;
	/** Create or overwrite a file, creating parent folders as needed. */
	write(path: string, content: string): Promise<void>;
	/** Raw file bytes, or null if it does not exist. */
	readBinary(path: string): Promise<Uint8Array | null>;
	/** Create or overwrite a file with raw bytes, creating parent folders as needed. */
	writeBinary(path: string, data: Uint8Array): Promise<void>;
	/** File size in bytes, or null if it does not exist. */
	size(path: string): Promise<number | null>;
	/** When a file was last written (ms since the epoch), or null if it doesn't exist or isn't known. */
	mtime?(path: string): Promise<number | null>;
	mkdir(path: string): Promise<void>;
	/** Delete a file (to trash where supported) or an empty folder. */
	remove(path: string): Promise<void>;
	rename(from: string, to: string): Promise<void>;
	exists(path: string): Promise<boolean>;
	onEvent(cb: (e: VaultEvent) => void): () => void;
	/**
	 * Keep a copy of a file's previous content outside sync (a local safety net, see `BACKUP_DIR`),
	 * before sync overwrites or removes it.
	 */
	backup?(path: string, data: string | Uint8Array): Promise<void>;
	/** Delete safety copies older than `maxAgeMs`. */
	pruneBackups?(maxAgeMs: number): Promise<void>;
	/**
	 * Ids of the community plugins the app has installed right now (enabled or not), or null if
	 * that isn't known. Tells a plugin uninstalled from a plugin whose files went missing.
	 */
	installedPlugins?(): string[] | null;
}

/** Where local safety copies go: a hidden folder at the vault root (Obsidian and Tezca ignore it). */
export const BACKUP_DIR = ".tezca-backup";
/** How long safety copies are kept. */
export const BACKUP_MAX_AGE_MS = 30 * 24 * 3600_000;

/** `.tezca-backup/<date>/<time> <path>` for a copy of `path` taken at `now`. */
export function backupPath(path: string, now = new Date()): string {
	const iso = now.toISOString(); // 2026-11-24T11:37:21.123Z
	const day = iso.slice(0, 10);
	const time = iso.slice(11, 19).replace(/:/g, "") + iso.slice(20, 23);
	return `${BACKUP_DIR}/${day}/${time}/${path}`;
}

/** In-memory vault used by tests and the simulator. Emits events asynchronously like Obsidian. */
export class MemoryVault implements VaultAdapter {
	/** Text files hold strings; binary files written with writeBinary hold bytes. */
	files = new Map<string, string | Uint8Array>();
	folders = new Set<string>();
	/** When each file was last written through this class (files put in `files` directly have none). */
	mtimes = new Map<string, number>();
	/** Safety copies taken by sync (path → content), see `VaultAdapter.backup`. */
	backups = new Map<string, string | Uint8Array>();
	/** What `installedPlugins` reports (null: not known). */
	installed: string[] | null = null;
	private listeners = new Set<(e: VaultEvent) => void>();

	installedPlugins(): string[] | null {
		return this.installed;
	}

	async backup(path: string, data: string | Uint8Array): Promise<void> {
		let p = backupPath(path);
		for (let i = 2; this.backups.has(p); i++) p = `${backupPath(path)} ${i}`;
		this.backups.set(p, typeof data === "string" ? data : data.slice());
	}

	private emit(e: VaultEvent) {
		setTimeout(() => {
			for (const l of this.listeners) l(e);
		}, 0);
	}

	private ensureParents(path: string, silent = false) {
		const parts = path.split("/");
		for (let i = 1; i < parts.length; i++) {
			const dir = parts.slice(0, i).join("/");
			if (!this.folders.has(dir)) {
				this.folders.add(dir);
				if (!silent) this.emit({ type: "create", path: dir, kind: "folder" });
			}
		}
	}

	async list() {
		return [
			...[...this.folders].map((path) => ({ path, kind: "folder" as const })),
			...[...this.files.keys()].map((path) => ({ path, kind: "file" as const })),
		];
	}
	async read(path: string): Promise<string | null> {
		const v = this.files.get(path);
		return v === undefined ? null : typeof v === "string" ? v : new TextDecoder().decode(v);
	}
	async readBinary(path: string): Promise<Uint8Array | null> {
		const v = this.files.get(path);
		return v === undefined ? null : typeof v === "string" ? new TextEncoder().encode(v) : v.slice();
	}
	async size(path: string): Promise<number | null> {
		const b = await this.readBinary(path);
		return b ? b.length : null;
	}
	async mtime(path: string): Promise<number | null> {
		return this.files.has(path) ? (this.mtimes.get(path) ?? null) : null;
	}
	async write(path: string, content: string) {
		this.put(path, content);
	}
	async writeBinary(path: string, data: Uint8Array) {
		this.put(path, data.slice());
	}
	private put(path: string, content: string | Uint8Array) {
		this.ensureParents(path);
		const existed = this.files.has(path);
		this.files.set(path, content);
		this.mtimes.set(path, Date.now());
		this.emit({ type: existed ? "modify" : "create", path, kind: "file" });
	}
	async mkdir(path: string) {
		if (this.folders.has(path)) return;
		this.ensureParents(path);
		this.folders.add(path);
		this.emit({ type: "create", path, kind: "folder" });
	}
	async remove(path: string) {
		this.mtimes.delete(path);
		if (this.files.delete(path)) this.emit({ type: "delete", path, kind: "file" });
		else if (this.folders.has(path)) {
			const prefix = path + "/";
			if ([...this.files.keys(), ...this.folders].some((p) => p.startsWith(prefix))) throw new Error("folder not empty");
			this.folders.delete(path);
			this.emit({ type: "delete", path, kind: "folder" });
		}
	}
	async rename(from: string, to: string) {
		if (this.files.has(to) || this.folders.has(to)) throw new Error(`rename target exists: ${to}`);
		if (this.files.has(from)) {
			this.ensureParents(to);
			this.files.set(to, this.files.get(from)!);
			this.files.delete(from);
			this.moveMtime(from, to);
			this.emit({ type: "rename", path: to, oldPath: from, kind: "file" });
			return;
		}
		if (!this.folders.has(from)) throw new Error(`rename source missing: ${from}`);
		this.ensureParents(to);
		const prefix = from + "/";
		// Like Obsidian: one event for the folder, then one for each folder and file inside it.
		const events: VaultEvent[] = [{ type: "rename", path: to, oldPath: from, kind: "folder" }];
		for (const f of [...this.folders]) {
			if (f === from || f.startsWith(prefix)) {
				this.folders.delete(f);
				this.folders.add(to + f.slice(from.length));
				if (f !== from) events.push({ type: "rename", path: to + f.slice(from.length), oldPath: f, kind: "folder" });
			}
		}
		for (const [p, c] of [...this.files]) {
			if (p.startsWith(prefix)) {
				this.files.delete(p);
				this.files.set(to + p.slice(from.length), c);
				this.moveMtime(p, to + p.slice(from.length));
				events.push({ type: "rename", path: to + p.slice(from.length), oldPath: p, kind: "file" });
			}
		}
		for (const e of events) this.emit(e);
	}
	/** A rename keeps a file's modification time. */
	private moveMtime(from: string, to: string) {
		const t = this.mtimes.get(from);
		this.mtimes.delete(from);
		if (t === undefined) this.mtimes.delete(to);
		else this.mtimes.set(to, t);
	}
	async exists(path: string) {
		return this.files.has(path) || this.folders.has(path);
	}
	onEvent(cb: (e: VaultEvent) => void) {
		this.listeners.add(cb);
		return () => this.listeners.delete(cb);
	}

	// ── "user" operations for tests/sim: same as above but named for intent ──
	userWrite(path: string, content: string) {
		return this.write(path, content);
	}
	userWriteBinary(path: string, data: Uint8Array) {
		return this.writeBinary(path, data);
	}
}
