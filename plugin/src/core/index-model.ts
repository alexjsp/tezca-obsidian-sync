// The space index doc: fileId → { path, kind, deleted, … }. Format: protocol.md "Index document".
// Each entry is a nested Y.Map so concurrent edits to different fields merge.
import * as Y from "yjs";
import type { BlobRef } from "./blobs";

export type EntryKind = "md" | "folder" | "blob" | "canvas";

/** How many earlier versions a blob entry keeps. */
export const BLOB_HISTORY = 20;

export interface Entry {
	id: string;
	path: string; // relative to the space mount, no leading slash
	kind: EntryKind;
	deleted: boolean;
	ctime: number;
	mtime: number;
	/** Blob entries: current content, or null while the first upload is pending. */
	blob?: BlobRef | null;
	/** Blob entries: earlier versions, newest first. */
	prev?: BlobRef[];
	/**
	 * Deleted as part of a bulk delete the person confirmed on the device that made it, so other
	 * devices apply it without asking again (see DiskMirror's delete guards).
	 */
	confirmed?: boolean;
}

/** A name with a collision-rename suffix: "name (abcdef)" or "name (abcdef).ext". */
const SUFFIXED = / \([A-Za-z0-9_-]{6}\)(\.[^./]*)?$/;

export function canonicalPath(p: string): string {
	return p.normalize("NFC").toLowerCase();
}

export class IndexModel {
	readonly files: Y.Map<Y.Map<unknown>>;

	/**
	 * Lookup tables kept in step with the doc (built on first use, then updated per changed entry),
	 * so path lookups don't scan every entry: that made a first sync of thousands of notes quadratic.
	 */
	private cache: {
		/** canonical path → ids of live entries there */
		at: Map<string, Set<string>>;
		/** id → canonical path it is listed under in `at` */
		keyOf: Map<string, string>;
		/** paths with more than one live entry */
		multi: Set<string>;
		/** live entries named like "name (abcdef).ext" (a collision rename) */
		suffixed: Set<string>;
	} | null = null;
	private resolved: ReturnType<IndexModel["computePaths"]> | null = null;

	constructor(readonly ydoc: Y.Doc) {
		this.files = ydoc.getMap("files");
		this.files.observeDeep((events) => {
			this.resolved = null;
			if (!this.cache) return;
			const ids = new Set<string>();
			for (const ev of events) {
				if (ev.target === this.files) for (const id of ev.changes.keys.keys()) ids.add(id);
				else if (ev.path.length) ids.add(String(ev.path[0]));
			}
			for (const id of ids) this.recache(id);
		});
	}

	/** Inside a transaction the observer hasn't run yet: lookups must not trust the cache. */
	private get inTransaction(): boolean {
		return (this.ydoc as unknown as { _transaction: unknown })._transaction !== null;
	}

	private tables() {
		if (this.cache) return this.cache;
		this.cache = { at: new Map(), keyOf: new Map(), multi: new Set(), suffixed: new Set() };
		this.files.forEach((_, id) => this.recache(id));
		return this.cache;
	}

	private recache(id: string) {
		const c = this.cache!;
		const old = c.keyOf.get(id);
		if (old !== undefined) {
			const s = c.at.get(old)!;
			s.delete(id);
			if (s.size < 2) c.multi.delete(old);
			if (!s.size) c.at.delete(old);
			c.keyOf.delete(id);
		}
		c.suffixed.delete(id);
		const e = this.get(id);
		if (!e || e.deleted) return;
		const k = canonicalPath(e.path);
		let s = c.at.get(k);
		if (!s) c.at.set(k, (s = new Set()));
		s.add(id);
		if (s.size > 1) c.multi.add(k);
		c.keyOf.set(id, k);
		if (SUFFIXED.test(e.path)) c.suffixed.add(id);
	}

	/** Live entries whose path is `path` (case/normalisation-insensitively). */
	liveAt(path: string): Entry[] {
		if (this.inTransaction) return this.live().filter((e) => canonicalPath(e.path) === canonicalPath(path));
		const ids = this.tables().at.get(canonicalPath(path));
		return ids ? [...ids].map((id) => this.get(id)!).filter((e) => e && !e.deleted) : [];
	}

	/** Do two live entries (other than duplicate folders) share a path? */
	hasCollisions(): boolean {
		if (this.inTransaction) return this.computePaths().renames.length > 0;
		const c = this.tables();
		for (const k of c.multi) if ([...c.at.get(k)!].some((id) => this.get(id)?.kind !== "folder")) return true;
		return false;
	}

	/** Live entries with a collision-rename suffix in their name ("name (abcdef).ext"). */
	suffixedEntries(): Entry[] {
		if (this.inTransaction) return this.live().filter((e) => SUFFIXED.test(e.path));
		return [...this.tables().suffixed].map((id) => this.get(id)).filter((e): e is Entry => !!e && !e.deleted);
	}

	/** The live entry `resolvePaths` puts at `path`, without resolving every path. */
	ownerOf(path: string): Entry | undefined {
		if (this.inTransaction || this.hasCollisions()) return this.resolvePaths().byPath.get(canonicalPath(path));
		const ids = this.tables().at.get(canonicalPath(path));
		if (!ids) return undefined;
		let win: string | undefined;
		for (const id of ids) if (win === undefined || id < win) win = id;
		return win === undefined ? undefined : (this.get(win) ?? undefined);
	}

	get(id: string): Entry | null {
		const m = this.files.get(id);
		return m ? toEntry(id, m) : null;
	}

	all(): Entry[] {
		const out: Entry[] = [];
		this.files.forEach((m, id) => {
			const e = toEntry(id, m);
			if (e) out.push(e);
		});
		return out;
	}

	live(): Entry[] {
		return this.all().filter((e) => !e.deleted);
	}

	create(id: string, path: string, kind: EntryKind, origin?: unknown): void {
		this.ydoc.transact(() => {
			const m = new Y.Map<unknown>();
			const now = Date.now();
			m.set("path", path);
			m.set("kind", kind);
			m.set("deleted", false);
			m.set("ctime", now);
			m.set("mtime", now);
			this.files.set(id, m);
		}, origin);
	}

	setPath(id: string, path: string, origin?: unknown): void {
		const m = this.files.get(id);
		if (!m || m.get("path") === path) return;
		this.ydoc.transact(() => {
			m.set("path", path);
			m.set("mtime", Date.now());
		}, origin);
	}

	/** Record a new blob version (the current one moves into `prev`). No-op if unchanged. */
	setBlob(id: string, ref: BlobRef, origin?: unknown): void {
		const m = this.files.get(id);
		if (!m) return;
		const cur = parseRef(m.get("blob"));
		if (cur?.id === ref.id && cur.epoch === ref.epoch) return;
		this.ydoc.transact(() => {
			if (cur) {
				const prev = [cur, ...parseRefs(m.get("prev")).filter((r) => r.id !== ref.id && r.id !== cur.id)].slice(0, BLOB_HISTORY);
				m.set("prev", JSON.stringify(prev));
			}
			m.set("blob", JSON.stringify(ref));
			m.set("mtime", Date.now());
		}, origin);
	}

	/** Mark an entry deleted; `confirmed`: part of a bulk delete the person confirmed. */
	tombstone(id: string, origin?: unknown, confirmed = false): void {
		const m = this.files.get(id);
		if (!m || m.get("deleted") === true) return;
		this.ydoc.transact(() => {
			m.set("deleted", true);
			m.set("mtime", Date.now());
			if (confirmed) m.set("confirmed", true);
		}, origin);
	}

	revive(id: string, path: string, origin?: unknown): void {
		const m = this.files.get(id);
		if (!m) return;
		this.ydoc.transact(() => {
			m.set("deleted", false);
			if (m.has("confirmed")) m.delete("confirmed");
			m.set("path", path);
			m.set("mtime", Date.now());
		}, origin);
	}

	/**
	 * Map canonical path → winning live entry. When two live entries claim the same path
	 * (concurrent creates on two devices), the lexicographically smallest id wins and the
	 * others get a deterministic new path, which every client computes identically.
	 */
	resolvePaths(): { byPath: Map<string, Entry>; renames: { id: string; path: string }[] } {
		// Cached until the index changes; callers must not modify the result.
		if (this.inTransaction) return this.computePaths();
		return (this.resolved ??= this.computePaths());
	}

	private computePaths(): { byPath: Map<string, Entry>; renames: { id: string; path: string }[] } {
		const byPath = new Map<string, Entry>();
		const losers: Entry[] = [];
		const live = this.live().sort((a, b) => (a.id < b.id ? -1 : 1));
		for (const e of live) {
			const k = canonicalPath(e.path);
			if (byPath.has(k)) {
				if (e.kind === "folder" && byPath.get(k)!.kind === "folder") continue; // duplicate folder entries are harmless
				losers.push(e);
			} else byPath.set(k, e);
		}
		const renames: { id: string; path: string }[] = [];
		for (const e of losers) {
			const p = conflictPath(e.path, e.id);
			renames.push({ id: e.id, path: p });
			byPath.set(canonicalPath(p), { ...e, path: p });
		}
		return { byPath, renames };
	}
}

function toEntry(id: string, m: Y.Map<unknown>): Entry | null {
	const path = m.get("path");
	const kind = m.get("kind");
	if (typeof path !== "string" || (kind !== "md" && kind !== "folder" && kind !== "blob" && kind !== "canvas")) return null;
	const e: Entry = {
		id,
		path,
		kind,
		deleted: m.get("deleted") === true,
		ctime: Number(m.get("ctime") ?? 0),
		mtime: Number(m.get("mtime") ?? 0),
	};
	if (e.deleted && m.get("confirmed") === true) e.confirmed = true;
	if (kind === "blob") {
		e.blob = parseRef(m.get("blob"));
		e.prev = parseRefs(m.get("prev"));
	}
	return e;
}

function parseRef(v: unknown): BlobRef | null {
	if (typeof v !== "string") return null;
	try {
		const r = JSON.parse(v) as BlobRef;
		return typeof r.id === "string" && typeof r.hash === "string" && typeof r.epoch === "number" ? r : null;
	} catch {
		return null;
	}
}

function parseRefs(v: unknown): BlobRef[] {
	if (typeof v !== "string") return [];
	try {
		const a = JSON.parse(v) as unknown[];
		return Array.isArray(a) ? a.map((x) => parseRef(JSON.stringify(x))).filter((r): r is BlobRef => r !== null) : [];
	} catch {
		return [];
	}
}

export function conflictPath(path: string, id: string): string {
	const slash = path.lastIndexOf("/");
	const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
	const name = path.slice(slash + 1);
	const dot = name.lastIndexOf(".");
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const ext = dot > 0 ? name.slice(dot) : "";
	return `${dir}${stem} (${id.slice(0, 6)})${ext}`;
}
