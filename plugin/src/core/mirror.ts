// DiskMirror: keeps a space's files on disk and its CRDT state in agreement.
// Implements the disk contract in docs/plan.md ("Disk bridge / conflicts").
import type * as Y from "yjs";
import type { BlobClient, BlobRef } from "./blobs";
import { bytesFingerprint, fingerprint, randomId } from "./crypto";
import { REMOTE_ORIGIN, type DocSync, type RejectReason } from "./doc-sync";
import { IndexModel, canonicalPath, conflictPath, type Entry } from "./index-model";
import { INDEX_DOC, type SpaceSync } from "./space";
import { applyCanvas, canvasText, sameCanvas } from "./canvas";
import { applyTextDiff, normalizeEol, retained, threeWayMerge } from "./text-diff";
import { BACKUP_MAX_AGE_MS, type VaultAdapter, type VaultEvent } from "./vault";
import { Emitter, log, Semaphore } from "./util";

export const LOCAL_ORIGIN = "tezca-local";
export const TEXT_KEY = "content";

/** Last state where disk and CRDT agreed, per file id. */
interface Baseline {
	path: string; // space-relative
	hash: string;
	/** Doc seq when the baseline was recorded (decimal). Used by the startup fast path. */
	seq?: string;
}

interface MirrorState {
	baselines: Record<string, Baseline>;
	/** vault paths that are deliberately not synced (conflict artifacts, preserved files). */
	localOnly: string[];
	/** Why each local-only path is local-only (not recorded by older versions; see `localOnlyReason`). */
	localOnlyReasons?: Record<string, LocalOnlyReason>;
}

/**
 * Why a file is kept on this device only:
 * - "kept-after-delete": deleted on another device, but this device's copy was kept (it can sync again);
 * - "conflict-copy": a conflict copy, or a file moved aside for another one (deliberately local);
 * - "view-only": a file added in a shared folder that is view-only for this user.
 */
export type LocalOnlyReason = "kept-after-delete" | "conflict-copy" | "view-only";

/** A file kept on this device only, and why. */
export interface LocalOnlyFile {
	path: string;
	reason: LocalOnlyReason;
}

/** Keep a safety copy before a sync write that keeps less than this share of a file's text. */
const BACKUP_RETAINED_BELOW = 0.8;

export interface MirrorOptions {
	/** Vault folder the space is mounted at; "" for the root space. */
	mount: string;
	deviceName: string;
	/** Is this vault path currently bound to a live editor? */
	isBound?: (vaultPath: string) => boolean;
	/** Safety brake thresholds. */
	brake?: { minFiles: number; fraction: number };
	now?: () => Date;
	/** Transfers attachments and other non-Markdown files. Without it only Markdown syncs. */
	blobs?: BlobClient;
	/** Largest file (bytes) synced as a blob. */
	maxBlobBytes?: () => number;
	/** Delay before retrying a failed blob transfer. */
	retryMs?: number;
	/** Vault folders this mirror must leave alone (the root space skips share mounts). */
	excluded?: () => string[];
	/** Sync some files from the vault's config folder (root space only); see config-sync.ts. */
	config?: { dir: string; file: (rel: string) => boolean; folder: (rel: string) => boolean };
	/** Delete guard thresholds (defaults: `DEFAULT_DELETE_GUARDS`). */
	guards?: Partial<DeleteGuards>;
}

/**
 * When deletes are held back until the person confirms them ("delete guards"). Many files going
 * missing at once is far more often a glitch (a settings folder that couldn't be read for a moment,
 * a phone's storage acting up) than a decision, and a delete that reaches every device can't be
 * undone by any one of them. The same thresholds apply to deletes made here (held before they're
 * sent) and to deletes arriving from another device (held before this device's copies go).
 */
export interface DeleteGuards {
	/** Local deletes are collected until this long passes without another (at most 3× as long). */
	windowMs: number;
	/** More files than this deleted at once are held. */
	maxFiles: number;
	/** More settings files (in the config folder) than this deleted at once are held… */
	maxSettings: number;
	/** …and so are more than this many, when that's over half the settings files this device syncs. */
	settingsMajorityMin: number;
	/** A community plugin's code (main.js, manifest.json, styles.css) is only deleted with the plugin. */
	keepPluginCode: boolean;
}

export const DEFAULT_DELETE_GUARDS: DeleteGuards = { windowMs: 1000, maxFiles: 50, maxSettings: 10, settingsMajorityMin: 4, keepPluginCode: true };

/**
 * Deletes from another device count as made at once when the device that made them recorded them
 * within this long of each other (a glitch deletes everything within seconds; files deleted one by
 * one over a day, while this device was closed, aren't a mass delete).
 */
const INCOMING_SPAN_MS = 60_000;

/** A community plugin's code file in the config folder: "plugins/<id>/main.js" etc. */
const PLUGIN_CODE = /^plugins\/([^/]+)\/(?:main\.js|manifest\.json|styles\.css)$/;

/** Default blob size cap when the host doesn't say. */
export const DEFAULT_MAX_BLOB_BYTES = 100 * 1024 * 1024;
const BLOB_CONCURRENCY = 4;
/** Files over this size transfer one at a time (see `transfer`). */
const LARGE_BLOB_BYTES = 8 * 1024 * 1024;
/** How many docs the startup reconcile fetches from the server ahead of the step that needs them. */
const PREFETCH_AHEAD = 24;
/** Downloaded blobs waiting to be written are kept up to this many bytes (oldest evicted first). */
const DOWNLOAD_CACHE_BYTES = 64 * 1024 * 1024;

/** What kind of entry a file at this path is. */
export function fileKind(path: string): "md" | "canvas" | "blob" {
	const p = path.toLowerCase();
	return p.endsWith(".md") ? "md" : p.endsWith(".canvas") ? "canvas" : "blob";
}

export interface MirrorNotice {
	/**
	 * "brake": changes made on this device are held back (see `forceReconcile`/`restoreMissing`);
	 * "held-deletes": deletes from another device are held back (see `applyHeldDeletes`/`keepHeldFiles`).
	 */
	kind: "conflict" | "brake" | "held-deletes" | "preserved" | "error" | "config";
	message: string;
	paths?: string[];
	/**
	 * Notices with the same `key` say the same thing about different files: several of them close
	 * together are shown as one, `summary(how many)`. Without it, a notice is only ever shown
	 * together with exact repeats (conflicts and errors are summarised by kind instead).
	 */
	batch?: { key: string; summary: (count: number) => string };
}

function keptAfterDelete(vp: string): MirrorNotice {
	return {
		kind: "preserved",
		message: `"${vp}" was deleted on another device but had local changes, so it was kept.`,
		paths: [vp],
		batch: { key: "deleted-kept", summary: (n) => `${n} files were deleted on another device but had local changes, so they were kept.` },
	};
}

export function textOf(doc: DocSync): Y.Text {
	return doc.ydoc.getText(TEXT_KEY);
}

/** How a doc-backed file kind maps between its disk text and its CRDT. */
export interface ContentModel {
	read(doc: DocSync): string;
	/** Make the doc hold `next`; with `base` (last synced text) only base→next changes are applied. */
	write(doc: DocSync, next: string, base: string | null): void;
	/** Same content (canvas ignores formatting)? */
	same(a: string, b: string): boolean;
	/** Merge disk's changes since `base` onto the CRDT. Returns false if that wasn't possible cleanly. */
	merge(doc: DocSync, base: string, disk: string): boolean;
}

// Notes are held in the CRDT with "\n" line breaks only, as the editor holds them (a "\r\n" in the
// Y.Text puts every editor position after it out of step). Docs written by older versions may still
// hold "\r": reads normalise, and any write replaces them.
const MARKDOWN: ContentModel = {
	read: (doc) => normalizeEol(textOf(doc).toString()),
	write: (doc, next) => void applyTextDiff(textOf(doc), normalizeEol(next), LOCAL_ORIGIN),
	same: (a, b) => normalizeEol(a) === normalizeEol(b),
	merge(doc, base, disk) {
		const { text, clean } = threeWayMerge(normalizeEol(base), normalizeEol(disk), normalizeEol(textOf(doc).toString()));
		applyTextDiff(textOf(doc), text, LOCAL_ORIGIN);
		return clean;
	},
};

const CANVAS: ContentModel = {
	read: (doc) => canvasText(doc.ydoc),
	write: (doc, next, base) => applyCanvas(doc.ydoc, base, next, LOCAL_ORIGIN),
	same: sameCanvas,
	merge(doc, base, disk) {
		applyCanvas(doc.ydoc, base, disk, LOCAL_ORIGIN); // per-node/field changes merge cleanly
		return true;
	},
};

/** The content model for a doc-backed entry kind. */
export function contentModel(kind: string): ContentModel {
	return kind === "canvas" ? CANVAS : MARKDOWN;
}

const isDocKind = (k: string | undefined) => k === "md" || k === "canvas";

/** Quiet period before verifying touched files against the CRDT. */
const SWEEP_DEBOUNCE_MS = 150;

/** The file changed on disk between our read and our write; the write was skipped. */
class DiskChanged extends Error {
	constructor(readonly vaultPath: string) {
		super(`disk changed under ${vaultPath}`);
	}
}

/** Why a note's local changes couldn't be synced, after "because" (see onDocReplaced). */
const REFUSED: Record<RejectReason, string> = {
	"too-large": "the change was too large for the server",
	quota: "you're over your storage quota on this server",
	forbidden: "you can no longer edit this shared folder",
	refused: "the server refused the change",
};

export class DiskMirror {
	readonly notices = new Emitter<MirrorNotice>();
	/** A doc's CRDT was replaced (DocSync.replaced): editors bound to it must rebind. */
	readonly docReplaced = new Emitter<DocSync>();
	readonly idleChanged = new Emitter<boolean>();
	index!: IndexModel;
	/** Fires when the set of local-only files changes. */
	readonly localOnlyChanged = new Emitter<void>();
	private state: MirrorState = { baselines: {}, localOnly: [] };
	private localOnly = new Set<string>();
	private ready = false;
	private queue: Promise<unknown> = Promise.resolve();
	private queueDepth = 0;
	private expectedWrites = new Map<string, string[]>(); // vault path → hashes
	private expectedDeletes = new Set<string>();
	private expectedRenames = new Map<string, string>(); // new path → old path
	/** File ids whose disk/CRDT agreement must be (re)verified. */
	private touched = new Set<string>();
	private sweepTimer: ReturnType<typeof setTimeout> | null = null;
	private offs: (() => void)[] = [];
	private stateTimer: ReturnType<typeof setTimeout> | null = null;
	private indexTimer: ReturnType<typeof setTimeout> | null = null;
	private stopped = false;
	/** Vault events seen before the startup reconcile finished. */
	private early: VaultEvent[] = [];
	/**
	 * Paths a queued local delete/rename is about to remove. A verify that runs first must not
	 * re-create the file (it would then be left behind, untracked, once the event is handled).
	 */
	private goingAway = new Map<string, number>();
	/** Paths removed by events buffered during startup (until those events are dispatched). */
	private earlyGone = new Set<string>();
	// Blob transfers run outside the serial queue; verifyBlob picks up their results.
	private downloaded = new Map<string, Uint8Array>(); // blob id → plaintext ready to write
	private downloadedBytes = 0;
	private uploaded = new Map<string, BlobRef>(); // plaintext hash → uploaded, not yet recorded
	/** Transfer key → entry ids to re-verify when it finishes (several entries can share a blob). */
	private inflight = new Map<string, Set<string>>();
	private transferSlots = new Semaphore(BLOB_CONCURRENCY);
	private retryIds = new Set<string>();
	private retryTimer: ReturnType<typeof setTimeout> | null = null;
	private tooLarge = new Set<string>();
	/** Doc id → fingerprint of the text last kept after the host refused it (see keepUnsynced). */
	private refusedText = new Map<string, string>();
	/** Doc ids whose refused text has been reported (see keepUnsynced): once each. */
	private refusedNoticed = new Set<string>();
	/** Entry id → hash of its local version being uploaded (not yet recorded in the index). */
	private unsyncedBlob = new Map<string, string>();
	/** Entry ids whose last verify failed with an error (already reported to the user). */
	private failing = new Set<string>();
	/** Fires when deletes are held back or let go. */
	readonly heldChanged = new Emitter<void>();
	/** Local deletes waiting for the delete window to close (entry ids; see `flushDeletes`). */
	private pendingDeletes = new Set<string>();
	private deleteTimer: ReturnType<typeof setTimeout> | null = null;
	private deleteWindowEnds = 0;
	/** Local deletes the guards held back, until the person applies them or restores the files. */
	private heldLocal = new Set<string>();
	/** Deletes from another device the guards held back (entry ids). */
	private heldRemote = new Set<string>();
	private incomingTimer: ReturnType<typeof setTimeout> | null = null;
	private incomingWindowEnds = 0;
	/** Deletes from another device applied lately: when, and the tombstone's time (see `tooManyIncoming`). */
	private recentIncoming: { at: number; mtime: number; settings: boolean }[] = [];
	/** Entries whose verify waits for a delete from another device to be applied at their path. */
	private afterIncoming = new Set<string>();
	/** The reconcile running now was confirmed by the person (its deletes are marked so). */
	private confirming = false;

	constructor(
		readonly space: SpaceSync,
		readonly vault: VaultAdapter,
		readonly opts: MirrorOptions,
	) {}

	private get stateKey() {
		return `mirror/${this.space.spaceId}`;
	}

	// ───────────── path helpers ─────────────

	toVault(rel: string): string {
		return this.opts.mount ? `${this.opts.mount}/${rel}` : rel;
	}

	/** Vault path → space-relative path, or null if outside this space's mount. */
	toRel(vaultPath: string): string | null {
		const m = this.opts.mount;
		if (!m) return vaultPath;
		if (vaultPath === m) return "";
		return vaultPath.startsWith(m + "/") ? vaultPath.slice(m.length + 1) : null;
	}

	/**
	 * Is this vault path something we sync? Notes, canvases and folders; other files (blobs) only
	 * when this space syncs attachments; settings files in the config folder as the config sync
	 * allows. Never local-only paths, and outside the config folder never hidden or excluded ones.
	 */
	inScope(vaultPath: string, kind: "file" | "folder"): boolean {
		return !this.localOnly.has(vaultPath) && this.syncable(vaultPath, kind);
	}

	/** Would this vault path be synced if it weren't local-only? (See `inScope`.) */
	private syncable(vaultPath: string, kind: "file" | "folder"): boolean {
		const rel = this.toRel(vaultPath);
		if (rel === null || rel === "") return false;
		const cfg = this.opts.config;
		if (cfg && (rel === cfg.dir || rel.startsWith(cfg.dir + "/"))) {
			if (rel === cfg.dir) return kind === "folder";
			const inner = rel.slice(cfg.dir.length + 1);
			if (inner.split("/").some((seg) => seg.startsWith("."))) return false;
			return kind === "file" ? cfg.file(inner) : cfg.folder(inner);
		}
		if (rel.split("/").some((seg) => seg.startsWith("."))) return false;
		// No backslashes or control characters, which Obsidian would turn into other paths.
		// eslint-disable-next-line no-control-regex
		if (/[\\\x00-\x1f\x7f]/.test(rel)) return false;
		// A share's own files: the whole vault path must be ordinary too (never inside a hidden
		// folder such as the config folder).
		if (this.opts.mount && vaultPath.split("/").some((seg) => seg.startsWith("."))) return false;
		if (this.opts.excluded?.().some((m) => vaultPath === m || vaultPath.startsWith(m + "/"))) return false;
		if (kind === "file") return fileKind(rel) !== "blob" || this.opts.blobs !== undefined;
		return true;
	}

	private isBound(vaultPath: string): boolean {
		return this.opts.isBound?.(vaultPath) ?? false;
	}

	// ───────────── lifecycle ─────────────

	async start(): Promise<void> {
		const st = await this.space.store.get<MirrorState>(this.stateKey);
		if (st) this.state = st;
		this.indexBaselines();
		this.localOnly = new Set(this.state.localOnly);
		this.index = new IndexModel(this.space.index.ydoc);
		this.offs.push(
			this.vault.onEvent((e) => this.onVaultEvent(e)),
			this.space.index.remoteApplied.on(() => this.scheduleIndexReconcile()),
			this.space.docReplaced.on((r) => this.onDocReplaced(r.docId, r.doc, r.old, r.reason)),
			this.space.docApplied.on((docId) => {
				if (docId !== INDEX_DOC) this.scheduleWrite(docId);
			}),
			this.space.remoteChanged.on((docId) => {
				if (this.ready && docId !== INDEX_DOC) this.fetchRemote(docId);
			}),
			this.space.pushesAcked.on((doc) => this.advanceBaseline(doc)),
		);
	}

	/**
	 * Run the startup reconcile. Call once the index has synced with the server
	 * (or immediately when offline, to work from local state).
	 */
	async initialReconcile(): Promise<void> {
		// Local changes made before now (e.g. while waiting for the host) are applied first: a rename
		// must stay a rename, not look like "deleted while closed" plus a new file to the reconcile
		// (which detached the note from everyone else's concurrent edits).
		const before = this.early;
		this.early = [];
		this.earlyGone.clear();
		for (const ev of before) this.dispatchEvent(ev);
		if (!this.opts.mount) void this.vault.pruneBackups?.(BACKUP_MAX_AGE_MS).catch((e) => log.warn("couldn't prune safety copies", e));
		await this.enqueue(() => this.reconcileAll());
		this.ready = true;
		if (this.incomingDeletes().length) this.scheduleIncoming(); // any the safety brake left
		const during = this.early;
		this.early = [];
		for (const ev of during) this.onVaultEvent(ev);
		this.earlyGone.clear();
		for (const d of this.space.staleDocs()) if (d !== INDEX_DOC) this.fetchRemote(d);
		const first = this.touched.values().next();
		if (!first.done) this.touch(first.value);
	}

	get isReady(): boolean {
		return this.ready;
	}

	/**
	 * Stop reacting to vault events right now (synchronously). Used when this mirror's mount is
	 * about to move or disappear: the events that follow must not be read as edits or deletes.
	 */
	suspend(): void {
		this.stopped = true;
	}

	/** Can this device change the space (owner/editor)? Viewers' local changes are reverted. */
	private get readOnly(): boolean {
		return !this.space.canWrite();
	}

	async stop(): Promise<void> {
		this.stopped = true;
		for (const off of this.offs) off();
		if (this.sweepTimer) clearTimeout(this.sweepTimer);
		if (this.retryTimer) clearTimeout(this.retryTimer);
		// Deletes still waiting are left undone: the next startup finds the files missing and
		// decides then (its safety brake included).
		if (this.deleteTimer) clearTimeout(this.deleteTimer);
		if (this.incomingTimer) clearTimeout(this.incomingTimer);
		this.deleteTimer = this.incomingTimer = null;
		await this.queue.catch(() => undefined);
		await this.saveState();
	}

	/** Resolves when all queued work has finished. */
	async idle(): Promise<void> {
		for (;;) {
			const q = this.queue;
			await q.catch(() => undefined);
			const waiting = this.sweepTimer || this.deleteTimer || this.incomingTimer;
			if (q === this.queue && this.touched.size === 0 && !waiting && this.inflight.size === 0) return;
			if (q === this.queue) await new Promise((r) => setTimeout(r, SWEEP_DEBOUNCE_MS + 10));
		}
	}

	private enqueue<T>(fn: () => Promise<T>): Promise<T> {
		this.queueDepth++;
		if (this.queueDepth === 1) this.idleChanged.emit(false);
		const run = this.queue.then(
			() => (this.stopped ? (undefined as T) : fn()),
			() => (this.stopped ? (undefined as T) : fn()),
		);
		this.queue = run
			.catch((e) => {
				if (e instanceof DiskChanged) return this.touchPath(e.vaultPath);
				log.error("mirror task failed", e);
				this.notices.emit({ kind: "error", message: `Couldn't sync a change: ${e instanceof Error ? e.message : String(e)}` });
			})
			.finally(() => {
				this.queueDepth--;
				if (this.queueDepth === 0) this.idleChanged.emit(true);
			});
		return run;
	}

	// ───────────── state ─────────────

	private async setBaseline(id: string, rel: string, text: string) {
		const hash = fingerprint(text);
		const prev = this.state.baselines[id];
		this.putBaseline(id, { path: rel, hash, seq: this.space.localSeq(id).toString() });
		this.scheduleStateSave();
		if (prev?.hash !== hash) await this.space.store.put(`basetext/${this.space.spaceId}/${id}`, text);
	}

	/**
	 * Our edits to a doc were acknowledged, which moves its seq past the one its baseline recorded.
	 * If the doc still holds the baseline's text, disk and CRDT agree at the new seq too: record it,
	 * so the next startup can skip this file (its fast path needs the seqs to match).
	 */
	private advanceBaseline(doc: DocSync) {
		const base = this.state.baselines[doc.docId];
		const e = this.index?.get(doc.docId);
		if (this.stopped || !base || !e || !isDocKind(e.kind) || doc.hasPending) return;
		const seq = doc.lastSeq.toString();
		if (base.seq === seq || fingerprint(contentModel(e.kind).read(doc)) !== base.hash) return;
		this.putBaseline(doc.docId, { ...base, seq });
		this.scheduleStateSave();
	}

	private setBlobBaseline(id: string, rel: string, hash: string) {
		this.putBaseline(id, { path: rel, hash });
		this.scheduleStateSave();
	}

	/** Content fingerprint of a file on disk (text or bytes per its kind), or null if missing. */
	private async diskHash(vp: string, kind: "md" | "canvas" | "blob" | "folder"): Promise<string | null> {
		if (kind === "blob") {
			const b = await this.vault.readBinary(vp);
			return b ? bytesFingerprint(b) : null;
		}
		const t = await this.readText(vp);
		return t === null ? null : fingerprint(t);
	}

	/**
	 * Disk fingerprints the startup reconcile took while planning (canonical vault path → hash), so
	 * its steps needn't read each file again. Only hashes are kept, never contents. Anything this
	 * mirror does to a path drops its entry; edits by others arrive as vault events, which are
	 * handled after the reconcile.
	 */
	private peeked = new Map<string, string>();

	private takePeek(vp: string): string | undefined {
		const k = canonicalPath(vp);
		const h = this.peeked.get(k);
		this.peeked.delete(k);
		return h;
	}

	private forgetPeek(...vps: string[]) {
		if (this.peeked.size) for (const vp of vps) this.peeked.delete(canonicalPath(vp));
	}

	/** Vault paths whose file uses "\r\n" line breaks (kept when sync rewrites the file). */
	private crlf = new Set<string>();

	/**
	 * A note/canvas file's text with "\n" line breaks, as the CRDT holds it. Everything the mirror
	 * compares or hashes is in this form. The file's own line-break style is remembered and restored
	 * when sync writes it, so a "\r\n" file isn't rewritten just to change its line breaks.
	 */
	private async readText(vp: string): Promise<string | null> {
		const t = await this.vault.read(vp);
		if (t === null) return null;
		if (t.includes("\r\n")) this.crlf.add(vp);
		else if (t.includes("\n")) this.crlf.delete(vp);
		return normalizeEol(t);
	}

	/** Canonical path → ids with a baseline there (kept in step by `putBaseline`/`dropBaseline`). */
	private basePaths = new Map<string, Set<string>>();

	private indexBaselines() {
		this.basePaths.clear();
		for (const [id, b] of Object.entries(this.state.baselines)) this.indexBase(id, b.path);
	}

	private indexBase(id: string, path: string) {
		const k = canonicalPath(path);
		let s = this.basePaths.get(k);
		if (!s) this.basePaths.set(k, (s = new Set()));
		s.add(id);
	}

	private unindexBase(id: string, path: string) {
		const k = canonicalPath(path);
		const s = this.basePaths.get(k);
		if (!s) return;
		s.delete(id);
		if (!s.size) this.basePaths.delete(k);
	}

	private putBaseline(id: string, b: Baseline) {
		const prev = this.state.baselines[id];
		if (prev) this.unindexBase(id, prev.path);
		this.state.baselines[id] = b;
		this.indexBase(id, b.path);
	}

	/** Ids whose baseline (the file this device last put on disk for them) is at canonical path `k`. */
	private baselinesAt(k: string): string[] {
		const s = this.basePaths.get(k);
		return s ? [...s] : [];
	}

	private dropBaseline(id: string) {
		this.boundSaves.delete(id);
		if (!(id in this.state.baselines)) return;
		this.unindexBase(id, this.state.baselines[id].path);
		delete this.state.baselines[id];
		this.scheduleStateSave();
		void this.space.store.delete(`basetext/${this.space.spaceId}/${id}`);
	}

	private addLocalOnly(vaultPath: string, reason: LocalOnlyReason) {
		this.localOnly.add(vaultPath);
		this.state.localOnly = [...this.localOnly];
		(this.state.localOnlyReasons ??= {})[vaultPath] = reason;
		this.scheduleStateSave();
		this.localOnlyChanged.emit();
	}

	private dropLocalOnly(vaultPath: string) {
		if (!this.localOnly.delete(vaultPath)) return;
		this.state.localOnly = [...this.localOnly];
		if (this.state.localOnlyReasons) delete this.state.localOnlyReasons[vaultPath];
		this.scheduleStateSave();
		this.localOnlyChanged.emit();
	}

	/**
	 * Why a path is local-only. For paths recorded before reasons were: a conflict copy is known by
	 * its name, a file in a view-only share by the share; anything else was kept after a delete.
	 */
	private localOnlyReason(vaultPath: string): LocalOnlyReason {
		const r = this.state.localOnlyReasons?.[vaultPath];
		if (r) return r;
		if (/ \(conflict [^/]*\)[^/]*$/.test(vaultPath)) return "conflict-copy";
		return this.readOnly ? "view-only" : "kept-after-delete";
	}

	/**
	 * A live entry from another device now sits at (or was renamed onto) a path this device keeps
	 * after a delete: it's newer than the delete that made the path local-only, so the path syncs
	 * again and the usual rules decide between it and the file here (`verifyFile`/`verifyBlob`: a
	 * settings file takes the other device's version, keeping this one as a local safety copy; a
	 * note or attachment keeps this one as a conflict copy). Paths not synced from this device at
	 * the moment (e.g. that kind of settings file is turned off here) stay kept.
	 */
	private releaseKept(entries: Iterable<Entry>): void {
		if (!this.localOnly.size) return;
		const kept = new Map<string, string>(); // canonical vault path → kept path
		for (const vp of this.localOnly) if (this.localOnlyReason(vp) === "kept-after-delete") kept.set(canonicalPath(vp), vp);
		if (!kept.size) return;
		for (const e of entries) {
			if (e.kind === "folder") continue;
			const vp = kept.get(canonicalPath(this.toVault(e.path)));
			if (vp === undefined || !this.syncable(vp, "file")) continue;
			log.info(`${vp} was kept here after a delete and now has a newer version from another device: it syncs again`);
			this.dropLocalOnly(vp);
		}
	}

	/** Files kept on this device only that are still there, and why. */
	async localOnlyFiles(): Promise<LocalOnlyFile[]> {
		const out: LocalOnlyFile[] = [];
		for (const path of [...this.localOnly].sort())
			if ((await this.vault.size(path)) !== null) out.push({ path, reason: this.localOnlyReason(path) });
		return out;
	}

	/**
	 * Sync files that were kept here after being deleted on another device again: each is added
	 * back exactly as a file just created here would be, unless another device has a version at its
	 * path by now (see `releaseKept`). `paths` (vault paths) defaults to all of them; other local-only
	 * files (conflict copies, view-only shares) are never resumed. Files no longer on disk are
	 * forgotten. Returns how many were added back.
	 */
	resumeLocalOnly(paths?: string[]): Promise<number> {
		return this.enqueue(async () => {
			if (this.readOnly) return 0;
			let done = 0;
			for (const vp of paths ?? [...this.localOnly]) {
				if (!this.localOnly.has(vp) || this.localOnlyReason(vp) !== "kept-after-delete") continue;
				this.dropLocalOnly(vp);
				if ((await this.vault.size(vp)) === null) continue;
				if (!this.inScope(vp, "file")) {
					// Not synced from this device at the moment (e.g. that kind of settings file is turned
					// off here): it stays kept, so turning that on later doesn't bring it back unasked.
					this.addLocalOnly(vp, "kept-after-delete");
					continue;
				}
				const rel = this.toRel(vp)!;
				for (const id of this.baselinesAt(canonicalPath(rel))) if (this.index.get(id)?.deleted) this.dropBaseline(id);
				const live = this.entryByPath(rel);
				if (live && live.kind !== "folder") {
					// Another device has a version here since the delete (newer than this file): it isn't
					// overwritten with this one. The usual rules decide, as in `releaseKept`.
					this.touch(live.id);
					done++;
					continue;
				}
				// The user chose to sync it again: it's a new file, not one to weigh against an old
				// delete (which would keep it local again, or remove it).
				await this.importNewFile(vp);
				done++;
			}
			await this.saveState();
			return done;
		});
	}

	private scheduleStateSave() {
		if (this.stateTimer) return;
		this.stateTimer = setTimeout(() => {
			this.stateTimer = null;
			void this.saveState();
		}, 500);
	}

	async saveState(): Promise<void> {
		if (this.stateTimer) {
			clearTimeout(this.stateTimer);
			this.stateTimer = null;
		}
		await this.space.store.put(this.stateKey, this.state);
	}

	/**
	 * The live entry for a file at `rel` on disk. Prefers the file we last materialized there
	 * (baseline), because during path collisions or pending renames the index's owner of a path
	 * can differ from what is actually on disk; falls back to the index.
	 */
	private entryByPath(rel: string): Entry | undefined {
		for (const id of this.baselinesAt(canonicalPath(rel))) {
			const e = this.index.get(id);
			if (e && !e.deleted) return e;
		}
		return this.index.ownerOf(rel);
	}

	// ───────────── local safety copies ─────────────

	/** Keep a copy of a file's current content outside sync (best effort: never blocks sync). */
	private async backup(vaultPath: string, data: string | Uint8Array): Promise<void> {
		try {
			await this.vault.backup?.(vaultPath, data);
		} catch (e) {
			log.warn(`couldn't keep a safety copy of ${vaultPath}`, e);
		}
	}

	/** Before replacing (with `next`) or removing (null) a settings file, keep its current bytes. */
	private async backupConfig(vaultPath: string, next: Uint8Array | null): Promise<void> {
		const rel = this.toRel(vaultPath);
		if (rel === null || !this.isConfigPath(rel)) return;
		const cur = await this.vault.readBinary(vaultPath).catch(() => null);
		if (!cur || !cur.length || (next && bytesFingerprint(cur) === bytesFingerprint(next))) return;
		await this.backup(vaultPath, cur);
	}

	// ───────────── expected self-events ─────────────

	/**
	 * Write a file we own the content of. With `expected`, this is a compare-and-swap: if the
	 * file no longer holds `expected` (a user edit landed after we read it) nothing is written and
	 * DiskChanged is thrown; the file is re-verified shortly after.
	 */
	private async selfWrite(vaultPath: string, text: string, expected?: string | null) {
		if (expected !== undefined && (await this.readText(vaultPath)) !== (expected === null ? null : normalizeEol(expected))) throw new DiskChanged(vaultPath);
		text = normalizeEol(text);
		// Overwriting a file in a way that loses much of it: keep the old text locally first.
		if (typeof expected === "string" && normalizeEol(expected) !== text && expected.trim() && retained(expected, text) < BACKUP_RETAINED_BELOW)
			await this.backup(vaultPath, expected);
		this.forgetPeek(vaultPath);
		const list = this.expectedWrites.get(vaultPath) ?? [];
		list.push(fingerprint(text));
		if (list.length > 8) list.shift();
		this.expectedWrites.set(vaultPath, list);
		await this.vault.write(vaultPath, this.crlf.has(vaultPath) ? text.replace(/\n/g, "\r\n") : text);
	}

	/** Write bytes we own; with `expected` (a disk hash, or null for "absent") a compare-and-swap. */
	private async selfWriteBinary(vaultPath: string, data: Uint8Array, expected?: string | null) {
		if (expected !== undefined && (await this.diskHash(vaultPath, "blob")) !== expected) throw new DiskChanged(vaultPath);
		await this.backupConfig(vaultPath, data);
		this.forgetPeek(vaultPath);
		const list = this.expectedWrites.get(vaultPath) ?? [];
		list.push(bytesFingerprint(data));
		if (list.length > 8) list.shift();
		this.expectedWrites.set(vaultPath, list);
		await this.vault.writeBinary(vaultPath, data);
	}

	private consumeExpectedWrite(vaultPath: string, text: string): boolean {
		return this.consumeExpectedHash(vaultPath, fingerprint(normalizeEol(text)));
	}

	private consumeExpectedHash(vaultPath: string, h: string): boolean {
		const list = this.expectedWrites.get(vaultPath);
		if (!list) return false;
		const i = list.indexOf(h);
		if (i === -1) return false;
		list.splice(0, i + 1); // this and every older expectation are settled
		if (!list.length) this.expectedWrites.delete(vaultPath);
		return true;
	}

	private async selfRemove(vaultPath: string) {
		await this.backupConfig(vaultPath, null); // settings files are deleted outright, not trashed
		this.expectedDeletes.add(vaultPath);
		this.forgetPeek(vaultPath);
		try {
			await this.vault.remove(vaultPath);
		} catch (e) {
			this.expectedDeletes.delete(vaultPath);
			throw e;
		}
	}

	private async selfRename(from: string, to: string) {
		this.expectedRenames.set(to, from);
		this.forgetPeek(from, to);
		try {
			await this.vault.rename(from, to);
		} catch (e) {
			this.expectedRenames.delete(to);
			throw e;
		}
		if (this.crlf.delete(from)) this.crlf.add(to);
		// The folders it left may now be empty leftovers of a folder renamed elsewhere.
		const parts = from.split("/");
		for (let i = parts.length - 1; i > 0; i--) this.vacated.add(parts.slice(0, i).join("/"));
	}

	/** Folders that sync moved files out of (see `removeVacatedFolders`). */
	private vacated = new Set<string>();

	/**
	 * A folder renamed on another device arrives as its files moving; the old folder stays behind,
	 * empty. Remove such folders, deepest first, when empty and no synced folder lives there.
	 */
	private async removeVacatedFolders(): Promise<void> {
		if (!this.vacated.size) return;
		const dirs = [...this.vacated].sort((a, b) => b.length - a.length);
		this.vacated.clear();
		const live = new Set(this.index.live().filter((e) => e.kind === "folder").map((e) => canonicalPath(e.path)));
		for (const vp of dirs) {
			const rel = this.toRel(vp);
			if (!rel || live.has(canonicalPath(rel)) || !this.inScope(vp, "folder")) continue;
			if (this.opts.excluded?.().some((m) => m === vp || m.startsWith(vp + "/"))) continue;
			if (!(await this.vault.exists(vp))) continue;
			const prefix = vp + "/";
			if ((await this.vault.list()).some((i) => i.path.startsWith(prefix))) continue;
			try {
				await this.selfRemove(vp);
			} catch (err) {
				log.debug("folder remove failed", err);
			}
		}
	}

	// ───────────── conflict artifacts ─────────────

	/**
	 * Keep `text` as a local-only conflict copy next to `vaultPath` (never synced, so whatever kept
	 * it from syncing can't come round again) and say so: `why` prefixes the usual message, or
	 * builds the whole message from the copy's path.
	 */
	private async writeConflictCopy(vaultPath: string, text: string, why: string | ((copy: string) => string)): Promise<string> {
		let p = this.conflictCopyPath(vaultPath, 1);
		for (let i = 2; await this.vault.exists(p); i++) p = this.conflictCopyPath(vaultPath, i);
		this.addLocalOnly(p, "conflict-copy");
		if (this.crlf.has(vaultPath)) this.crlf.add(p);
		await this.selfWrite(p, text);
		const message = typeof why === "function" ? why(p) : `${why}: kept your version as "${p}"`;
		this.notices.emit({ kind: "conflict", message, paths: [vaultPath, p] });
		return p;
	}

	/**
	 * A doc dropped local changes the host refused for good and now holds the server's state
	 * (DocSync.discardLocal): keep what this device had as a conflict copy next to the note, then
	 * bring the note back in step with everyone else's.
	 */
	private onDocReplaced(docId: string, doc: DocSync, old: Y.Doc, reason: RejectReason) {
		if (this.keepUnsynced(docId, doc, old, reason)) return void this.docReplaced.emit(doc);
		void this.enqueue(async () => {
			const e = this.index.get(docId);
			if (!e || e.deleted || !isDocKind(e.kind)) return;
			const vp = this.toVault(e.path);
			const model = contentModel(e.kind);
			const mine = model.read({ ydoc: old } as DocSync);
			if (!model.same(mine, model.read(doc))) {
				await this.writeConflictCopy(vp, mine, (p) => `"${vp}" couldn't be synced because ${REFUSED[reason]}, so your version was saved as "${p}".${reason === "quota" ? " Ask the server's admin for more room." : ""}`);
			}
			// What this device had is now the common ancestor: the file on disk is brought to the
			// server's version, and only edits made since (if any) merge onto it.
			await this.setBaseline(docId, e.path, mine);
			this.touch(docId);
		});
		this.docReplaced.emit(doc);
	}

	/**
	 * The host refused this device's changes to a note it has nothing for (it never synced, or the
	 * server holds it empty): going back to the server's version would empty the note, and the
	 * conflict copy would hold all of it. Put this device's text into the fresh doc instead, before
	 * open editors rebind to it, so the file and the editors stay as they are, and no copy is made.
	 * A change refused for its size is offered again, in pieces each push can carry (applyTextDiff);
	 * anything else, or the same text refused again, waits until the note changes or the next
	 * connect, with one notice. Returns false to go back to the server's version as usual.
	 */
	private keepUnsynced(docId: string, doc: DocSync, old: Y.Doc, reason: RejectReason): boolean {
		if (reason === "forbidden") return false; // view-only now: the synced version wins, as for any edit
		const e = this.index.get(docId);
		if (!e || e.deleted || !isDocKind(e.kind)) return false;
		const model = contentModel(e.kind);
		if (doc.lastSeq !== 0n && !model.same(model.read(doc), "")) return false;
		const mine = model.read({ ydoc: old } as DocSync);
		if (model.same(mine, "")) return false;
		const vp = this.toVault(e.path);
		const print = fingerprint(mine);
		const again = this.refusedText.get(docId) === print;
		this.refusedText.set(docId, print);
		try {
			model.write(doc, mine, null);
		} catch (err) {
			log.warn(`could not keep ${vp} as it is after the host refused it`, err);
			return false;
		}
		if (reason === "too-large" && !again) {
			log.info(`${vp} was too large to sync in one change; offering it again in pieces`);
		} else {
			doc.holdPending();
			if (!this.refusedNoticed.has(docId)) {
				this.refusedNoticed.add(docId);
				this.notices.emit({
					kind: "error",
					message: `"${vp}" couldn't be synced because ${REFUSED[reason]}. It's kept on this device as it is.${reason === "quota" ? " Ask the server's admin for more room." : ""}`,
					paths: [vp],
				});
			}
		}
		void this.enqueue(async () => {
			await this.setBaseline(docId, e.path, mine);
			this.touch(docId);
		});
		return true;
	}

	private conflictCopyPath(vaultPath: string, n: number): string {
		const d = (this.opts.now?.() ?? new Date()).toISOString().slice(0, 16).replace("T", " ").replace(":", "");
		const slash = vaultPath.lastIndexOf("/");
		const dot = vaultPath.lastIndexOf(".");
		const cut = dot > slash + 1 ? dot : vaultPath.length;
		return `${vaultPath.slice(0, cut)} (conflict ${this.opts.deviceName} ${d}${n > 1 ? ` ${n}` : ""})${vaultPath.slice(cut)}`;
	}

	/** "dir/name (label).ext", made unique. */
	private async siblingPath(vaultPath: string, label: string): Promise<string> {
		const slash = vaultPath.lastIndexOf("/");
		const dot = vaultPath.lastIndexOf(".");
		const cut = dot > slash + 1 ? dot : vaultPath.length;
		const make = (n: number) => `${vaultPath.slice(0, cut)} (${label}${n > 1 ? ` ${n}` : ""})${vaultPath.slice(cut)}`;
		let p = make(1);
		for (let i = 2; await this.vault.exists(p); i++) p = make(i);
		return p;
	}

	private async writeConflictCopyBinary(vaultPath: string, data: Uint8Array, why: string): Promise<string> {
		const rel = this.toRel(vaultPath);
		if (rel !== null && this.isConfigPath(rel)) {
			// A copy next to a settings file would just be clutter Obsidian never reads.
			await this.backup(vaultPath, data);
			return vaultPath;
		}
		let p = this.conflictCopyPath(vaultPath, 1);
		for (let i = 2; await this.vault.exists(p); i++) p = this.conflictCopyPath(vaultPath, i);
		this.addLocalOnly(p, "conflict-copy");
		await this.selfWriteBinary(p, data);
		this.notices.emit({ kind: "conflict", message: `${why}: kept your version as "${p}"`, paths: [vaultPath, p] });
		return p;
	}

	// ───────────── startup reconcile ─────────────

	/**
	 * Apply what the safety brake held back (the person confirmed it): deletes made here at once,
	 * then the startup reconcile again without the brake. Deletes applied so are marked confirmed,
	 * so other devices don't ask again.
	 */
	async forceReconcile(): Promise<void> {
		await this.enqueue(async () => {
			const go: Entry[] = [];
			for (const id of this.heldLocal) {
				const e = this.index.get(id);
				if (e && !e.deleted && !(await this.vault.exists(this.placeOf(e)))) go.push(e);
			}
			this.heldLocal.clear();
			this.deleteEntries(go, true);
			this.heldChanged.emit();
			await this.reconcileAll(true);
		});
	}

	/** Write back every synced file that's missing on disk (the other answer to the brake). */
	restoreMissing(): void {
		const folders = [...this.heldLocal].map((id) => this.index.get(id)).filter((e): e is Entry => !!e && !e.deleted && e.kind === "folder");
		this.heldLocal.clear();
		this.heldChanged.emit();
		if (folders.length)
			void this.enqueue(async () => {
				for (const f of folders.sort((a, b) => a.path.length - b.path.length)) await this.vault.mkdir(this.toVault(f.path));
			});
		for (const e of this.index.live()) if (e.kind !== "folder") this.touch(e.id);
	}

	private async reconcileAll(force = false): Promise<void> {
		this.confirming = force;
		try {
			await this.reconcilePlan(force);
		} finally {
			this.confirming = false;
			this.peeked.clear();
		}
	}

	private async reconcilePlan(force: boolean): Promise<void> {
		// 1. deterministic resolution of path collisions in the index
		this.resolveCollisions();
		const disk = await this.vault.list();
		// Folders whose contents couldn't be listed (e.g. the config folder, unreadable for a moment):
		// entries in them are left alone this time, neither missing nor new as far as we know. The
		// next successful scan picks them up.
		const unlisted = disk.filter((i) => i.unlisted).map((i) => i.path);
		if (unlisted.length) log.warn(`couldn't list ${unlisted.join(", ")}; leaving what's in them for now`);
		const unknown = (rel: string) => unlisted.some((d) => this.toVault(rel) === d || this.toVault(rel).startsWith(d + "/"));
		const resolve = () => {
			const all = this.index.resolvePaths().byPath;
			if (!unlisted.length) return all;
			return new Map([...all].filter(([, e]) => !unknown(e.path)));
		};
		let byPath = resolve();
		this.releaseKept(byPath.values());

		const diskFiles = new Map<string, string>(); // canonical rel → actual vault path
		const diskFolders = new Map<string, string>();
		for (const item of disk) {
			if (!this.inScope(item.path, item.kind)) continue;
			const rel = this.toRel(item.path)!;
			if (unknown(rel)) continue;
			(item.kind === "file" ? diskFiles : diskFolders).set(canonicalPath(rel), item.path);
		}
		if (await this.detectOfflineRenames(byPath, diskFiles)) byPath = resolve();
		const allFiles = new Map(diskFiles);

		const plan: (() => Promise<void>)[] = [];
		const prefetch = new Map<() => Promise<void>, string>(); // step → doc it will wait for
		let overwrites = 0;
		let deletes = 0;
		/** Files deleted here while we weren't running (see the safety brake). */
		const gone: Entry[] = [];

		// 2. live index entries; entries that moved since we last materialized them go first, so
		//    their files leave the old path before another entry claims it.
		const moved = (e: Entry) => {
			const b = this.state.baselines[e.id];
			return b && b.path !== e.path ? 0 : 1;
		};
		for (const e of [...byPath.values()].sort((a, b) => moved(a) - moved(b))) {
			const k = canonicalPath(e.path);
			const vp = this.toVault(e.path);
			if (!this.inScope(vp, e.kind === "folder" ? "folder" : "file")) continue; // inside a share mount
			if (e.kind === "folder") {
				if (!diskFolders.has(k) && !this.deleting(e.id)) plan.push(() => this.vault.mkdir(vp));
				diskFolders.delete(k);
				continue;
			}
			const actual = diskFiles.get(k);
			diskFiles.delete(k);
			const base = this.state.baselines[e.id];
			if (base && base.path !== e.path && (actual === undefined || canonicalPath(base.path) !== k)) {
				// Renamed remotely while we were away: move the old file if it is still there. A file
				// already at the new path is not this note's (e.g. a note deleted there before the
				// rename): it must be dealt with first, never taken for this note's file.
				// (Looked up among all files on disk: another moved entry may have claimed them already.)
				const oldK = canonicalPath(base.path);
				const oldVp = allFiles.get(oldK);
				const there = allFiles.get(k);
				const occupied = there !== undefined && this.baselineAt(k, e.id) !== undefined;
				if (oldVp !== undefined || occupied) {
					if (oldVp !== undefined) diskFiles.delete(oldK);
					plan.push(async () => {
						const b = this.state.baselines[e.id];
						// Already moved (making room for another note) since this plan was made: verify instead.
						if (!b || b.path !== base.path) return this.touch(e.id);
						if (!(await this.clearRenameTarget(e, vp, oldVp))) return this.touch(e.id);
						if (oldVp !== undefined && (await this.vault.exists(oldVp))) await this.selfRename(oldVp, vp);
						this.putBaseline(e.id, { ...b, path: e.path });
						await this.reconcileEntry(e, vp, this.state.baselines[e.id]);
					});
					continue;
				}
			}
			// A file that can't be read now is left to its reconcile step (which logs and retries it).
			let decision = await this.peekFile(e, actual ?? vp, base, actual !== undefined).catch((err) => {
				log.warn(`could not read ${actual ?? vp}`, err);
				return "none" as const;
			});
			if (decision === "delete" && (await this.pluginCodeKept(e))) decision = "none"; // written back, see reconcileBlob
			if (decision === "overwrite") overwrites++;
			if (decision === "delete") {
				deletes++;
				gone.push(e);
			}
			const step = () =>
				this.reconcileEntry(e, actual ?? vp, base).catch((err) => {
					if (err instanceof DiskChanged) throw err;
					this.verifyFailed(e.id, err);
				});
			// It will wait for the doc to sync with the server: fetch it ahead (see runPlan).
			if (isDocKind(e.kind) && (!base || (this.space.heads.get(e.id) ?? 0n) > this.space.localSeq(e.id))) prefetch.set(step, e.id);
			plan.push(step);
		}

		// 3. tombstoned entries whose files are still on disk. A file sits where we last put it (its
		//    baseline), which differs from the index path if it was renamed elsewhere before the delete.
		const tombByPath = new Map<string, Entry>();
		const tombs = this.index.all().filter((e) => e.deleted);
		for (const e of tombs) {
			// Of several deletes at a path, the latest (a file written after it is new: see step 4).
			if (this.state.baselines[e.id]) continue;
			const k = canonicalPath(e.path);
			const o = tombByPath.get(k);
			if (!o || o.mtime <= e.mtime) tombByPath.set(k, e);
		}
		for (const e of tombs) {
			const b = this.state.baselines[e.id];
			if (b) tombByPath.set(canonicalPath(b.path), e);
		}

		// 4. disk files without a live entry
		const handled = new Set<string>();
		/** Deletes from other devices this device's files are waiting for (see `holdIncoming`). */
		const incoming: [Entry, string][] = [];
		let heldIncoming = new Set<string>();
		for (const [k, vp] of diskFiles) {
			const tomb = tombByPath.get(k);
			if (tomb && !this.state.baselines[tomb.id] && (await this.writtenSince(vp, tomb))) {
				// A settings file written here after it was deleted (Obsidian rewrites them all the
				// time, e.g. re-enabling a plugin after a reset): a new file, not one kept from before
				// the delete. Imported exactly as if Tezca had been running when it was written.
				plan.push(() => this.importNewFile(vp));
			} else if (tomb) {
				if (this.state.baselines[tomb.id] && !this.heldRemote.has(tomb.id)) incoming.push([tomb, vp]);
				handled.add(tomb.id);
				plan.push(async () => {
					if (!heldIncoming.has(tomb.id)) await this.handleRemoteDelete(tomb, vp);
				});
			} else plan.push(() => this.importNewFile(vp));
		}
		heldIncoming = await this.holdIncoming(incoming);
		for (const [tomb, vp] of incoming)
			if (!heldIncoming.has(tomb.id) && (await this.diskHash(vp, tomb.kind).catch(() => null)) === this.state.baselines[tomb.id].hash) deletes++;
		for (const [, vp] of diskFolders)
			plan.push(async () => {
				// Left behind by a folder renamed (or deleted) elsewhere while we were away: its files
				// just moved out or were removed.
				if (this.vacated.has(vp)) return;
				await this.importNewFolder(vp);
			});

		// 5. tombstones with baselines whose file is gone everywhere: forget the baseline. Only once
		//    the plan has run: until then a step may still need it to recognise the deleted file.
		plan.push(async () => {
			for (const e of tombs) {
				const b = this.state.baselines[e.id];
				if (!handled.has(e.id) && b && !unknown(b.path) && this.index.get(e.id)?.deleted) this.dropBaseline(e.id);
			}
		});

		// 6. safety brake
		const total = Math.max(1, [...byPath.values()].filter((e) => e.kind !== "folder").length);
		const brake = this.opts.brake ?? { minFiles: 20, fraction: 0.25 };
		const destructive = overwrites + deletes;
		// Also when many files went missing at once by the same measure as live deletes (`tooMany`):
		// e.g. the settings folder, a few percent of a big vault's files.
		if (!force && ((destructive > brake.minFiles && destructive / total > brake.fraction) || this.tooMany(gone))) {
			this.notices.emit({
				kind: "brake",
				message: `Sync paused: ${destructive} of ${total} files changed or went missing while Tezca wasn't running, so nothing was overwritten or deleted on your other devices. If that's intended, run the command "Force full reconcile". To get the files back instead, run "Restore files missing from this device".`,
			});
			this.brakeEngaged = true;
		}
		await this.runPlan(plan, prefetch);
		await this.removeVacatedFolders();
		this.brakeEngaged = false;
		await this.saveState();
	}

	/**
	 * Run the reconcile steps in order. A step that must wait for its doc to sync with the server
	 * (a note this device has never had, e.g. on a new device) would cost a round trip each: the
	 * next few such docs are fetched while earlier steps run, so they're ready when their turn comes.
	 */
	private async runPlan(plan: (() => Promise<void>)[], prefetch: Map<() => Promise<void>, string>): Promise<void> {
		const ids = [...prefetch.values()];
		let started = 0;
		let done = 0;
		const held: string[] = [];
		const pump = () => {
			for (; started < ids.length && started < done + PREFETCH_AHEAD; started++) {
				const id = ids[started];
				held.push(id);
				void this.space.acquireSynced(id).catch((e) => log.debug("prefetch failed", e));
			}
		};
		try {
			for (const step of plan) {
				pump();
				try {
					await step();
				} catch (e) {
					if (e instanceof DiskChanged) this.touchPath(e.vaultPath);
					else log.error("reconcile step failed", e);
				} finally {
					if (prefetch.has(step)) {
						done++;
						this.space.release(held.shift()!);
					}
				}
			}
		} finally {
			for (const id of held) this.space.release(id);
		}
	}

	private brakeEngaged = false;

	/**
	 * Renames made while we weren't running (Obsidian closed, or before its event was handled):
	 * a tracked file missing from its path plus an untracked file with exactly its last-synced
	 * content is the same file, moved. Recording it as a rename (not a delete plus a new file)
	 * keeps the file attached to other devices' concurrent edits.
	 */
	private async detectOfflineRenames(byPath: Map<string, Entry>, diskFiles: Map<string, string>): Promise<boolean> {
		const missing: Entry[] = [];
		for (const e of byPath.values()) {
			if (e.kind === "folder") continue;
			const base = this.state.baselines[e.id];
			if (!base || base.path !== e.path || diskFiles.has(canonicalPath(e.path))) continue;
			if (!this.inScope(this.toVault(e.path), "file")) continue;
			missing.push(e);
		}
		if (!missing.length) return false;
		const tombs = new Set<string>();
		for (const e of this.index.all()) {
			if (!e.deleted) continue;
			tombs.add(canonicalPath(e.path));
			const b = this.state.baselines[e.id];
			if (b) tombs.add(canonicalPath(b.path)); // where its file actually is here
		}
		const baseTexts = new Map<string, string | null>();
		let moved = false;
		for (const [k, vp] of diskFiles) {
			if (!missing.length) break;
			if (byPath.has(k) || tombs.has(k)) continue; // tracked, or deleted elsewhere
			const rel = this.toRel(vp)!;
			const kind = fileKind(rel);
			let match: Entry | undefined;
			if (kind === "blob") {
				// Attachments: exactly the last-synced bytes.
				const h = await this.diskHash(vp, "blob").catch(() => null);
				if (h === null) continue;
				const c = missing.filter((e) => e.kind === "blob" && this.state.baselines[e.id].hash === h);
				if (c.length === 1) match = c[0];
			} else {
				// Notes/canvases may also have been edited while closed: the clearly most similar
				// last-synced text, if similar enough.
				const D = await this.readText(vp).catch((err) => {
					log.warn(`could not read ${vp}`, err);
					return null;
				});
				if (D === null) continue;
				const scored: [Entry, number][] = [];
				for (const e of missing) {
					if (e.kind !== kind) continue;
					if (!baseTexts.has(e.id)) baseTexts.set(e.id, await this.baselineText(e.id, this.state.baselines[e.id]));
					const B = baseTexts.get(e.id);
					// How much of the last-synced text is still there (edits made while closed are fine).
					const score = this.state.baselines[e.id].hash === fingerprint(D) ? 1 : B === null || B === undefined ? 0 : retained(B, D);
					scored.push([e, score]);
				}
				scored.sort((x, y) => y[1] - x[1]);
				if (scored.length && scored[0][1] >= 0.7 && (scored.length === 1 || scored[0][1] - scored[1][1] >= 0.15)) match = scored[0][0];
			}
			if (!match) continue;
			missing.splice(missing.indexOf(match), 1);
			await this.ensureFolderEntries(rel);
			this.index.setPath(match.id, rel, LOCAL_ORIGIN);
			this.putBaseline(match.id, { ...this.state.baselines[match.id], path: rel });
			moved = true;
			log.info(`${match.path} was moved to ${rel} while sync wasn't running`);
		}
		if (moved) this.scheduleStateSave();
		return moved;
	}

	/**
	 * Was the settings file at `vp` written after `tomb` was deleted? Only settings files: see the
	 * startup reconcile. Unknown (no modification time) counts as no.
	 */
	private async writtenSince(vp: string, tomb: Entry): Promise<boolean> {
		const rel = this.toRel(vp);
		if (rel === null || !this.isConfigPath(rel) || !this.vault.mtime) return false;
		const t = await this.vault.mtime(vp).catch(() => null);
		return t !== null && t > tomb.mtime;
	}

	/** Dry-run classification used by the safety brake. */
	private async peekFile(e: Entry, vp: string, base: Baseline | undefined, onDisk: boolean): Promise<"none" | "overwrite" | "delete"> {
		if (!onDisk) return base ? "delete" : "none";
		if (!base) return "none";
		const dh = await this.diskHash(vp, e.kind);
		if (dh !== null) this.peeked.set(canonicalPath(vp), dh); // this entry's step reuses it
		if (e.kind === "blob") return dh === base.hash && e.blob && e.blob.hash !== base.hash ? "overwrite" : "none";
		if (dh !== base.hash) return "none";
		const seq = this.space.localSeq(e.id);
		const head = this.space.heads.get(e.id) ?? seq;
		return head > seq ? "overwrite" : "none";
	}

	private reconcileEntry(e: Entry, vp: string, base: Baseline | undefined): Promise<void> {
		if (this.readOnly) return this.verifyFile(e.id); // restores the synced version, never imports
		return e.kind === "blob" ? this.reconcileBlob(e, vp, base) : this.reconcileFile(e, vp, base);
	}

	/** Startup reconcile of a blob entry: detect offline deletes, then verify. */
	private async reconcileBlob(e: Entry, vp: string, base: Baseline | undefined): Promise<void> {
		if (base && !(await this.vault.exists(vp))) {
			if (this.removedLocally(vp, e.id)) return; // a local delete/move of it is queued
			// Deleted while we were not running. A newer remote version beats the delete, and a
			// plugin's code goes only with its plugin (see `pluginCodeKept`): both are written back.
			if (this.brakeEngaged) return;
			if ((!e.blob || e.blob.hash === base.hash) && !(await this.pluginCodeKept(e))) {
				this.index.tombstone(e.id, LOCAL_ORIGIN, this.confirming);
				this.dropBaseline(e.id);
				return;
			}
		}
		await this.verifyBlob(e.id);
	}

	/** Bring one live file entry and its disk file into agreement (three-way on baseline/disk/CRDT). */
	private async reconcileFile(e: Entry, vp: string, base: Baseline | undefined): Promise<void> {
		const stale = (this.space.heads.get(e.id) ?? 0n) > this.space.localSeq(e.id);
		if (base && !stale && base.path === e.path) {
			const dh0 = this.takePeek(vp) ?? (await this.diskHash(vp, e.kind));
			if (dh0 === base.hash && base.seq === this.space.localSeq(e.id).toString() && !this.space.isLoaded(e.id)) {
				// Disk unchanged since last sync and no newer remote state: nothing to do.
				return;
			}
		}
		// Without a baseline we're about to compare disk with the CRDT to decide who wins: make sure
		// the CRDT isn't just "not downloaded yet" (that once overwrote a note with empty text).
		const doc = stale || !base ? await this.space.acquireSynced(e.id) : await this.space.acquire(e.id);
		try {
			const model = contentModel(e.kind);
			const C = model.read(doc);
			const D = await this.readText(vp);
			if (D === null) {
				if (base && this.removedLocally(vp, e.id)) return; // a local delete/move of it is queued
				if (base) {
					// Previously materialized here and now gone: deleted while we were not running.
					if (fingerprint(C) === base.hash || !doc.isSynced) {
						if (this.brakeEngaged) return;
						this.index.tombstone(e.id, LOCAL_ORIGIN, this.confirming);
						this.dropBaseline(e.id);
					} else {
						// Remote edits since our baseline beat the offline delete.
						await this.selfWrite(vp, C, null);
						await this.setBaseline(e.id, e.path, C);
					}
				} else {
					await this.selfWrite(vp, C, null);
					await this.setBaseline(e.id, e.path, C);
				}
				return;
			}
			if (model.same(D, C)) {
				await this.setBaseline(e.id, e.path, D);
				return;
			}
			const dh = fingerprint(D);
			const ch = fingerprint(C);
			if (!base) {
				// No shared history: CRDT keeps the path, disk version is preserved.
				if (this.brakeEngaged) return;
				if (!doc.isSynced) return this.scheduleRetry(e.id); // decide once the synced text is here
				await this.writeConflictCopy(vp, D, "Local file differed from synced version");
				await this.selfWrite(vp, C, D);
				await this.setBaseline(e.id, e.path, C);
				return;
			}
			if (dh !== base.hash && ch === base.hash) {
				model.write(doc, D, await this.baselineText(e.id, base));
				await this.setBaseline(e.id, e.path, D);
				return;
			}
			if (dh === base.hash && ch !== base.hash) {
				if (this.brakeEngaged) return;
				await this.selfWrite(vp, C, D);
				await this.setBaseline(e.id, e.path, C);
				return;
			}
			// Both changed: merge disk's changes onto the CRDT.
			await this.mergeDiskIntoCrdt(e, vp, doc, D, base);
		} finally {
			this.space.release(e.id);
		}
	}

	private async baselineText(id: string, base: Baseline | undefined): Promise<string | null> {
		if (!base) return null;
		const t = (await this.space.store.get<string>(`basetext/${this.space.spaceId}/${id}`)) ?? null;
		return t !== null && fingerprint(t) === base.hash ? t : null;
	}

	private async mergeDiskIntoCrdt(e: Entry, vp: string, doc: DocSync, D: string, base: Baseline): Promise<void> {
		const model = contentModel(e.kind);
		const B = await this.baselineText(e.id, base);
		// Baseline text unavailable: cannot merge safely (keep the CRDT, preserve disk as a copy).
		let clean = false;
		if (B !== null) {
			try {
				clean = model.merge(doc, B, D);
			} catch (err) {
				log.warn(`could not merge ${vp}`, err); // e.g. a canvas file that isn't valid JSON
			}
		}
		if (!clean) await this.writeConflictCopy(vp, D, "Edits made outside Obsidian could not be merged automatically");
		const merged = model.read(doc);
		// The CRDT now contains D's changes: D is the new common ancestor until disk catches up.
		const rel = this.toRel(vp)!;
		await this.setBaseline(e.id, rel, D);
		if (!model.same(merged, D)) await this.selfWrite(vp, merged, D);
		await this.setBaseline(e.id, rel, merged);
	}

	// ───────────── local vault events ─────────────

	/**
	 * A local change in a view-only share: restore the synced entry at this path (verify keeps a
	 * conflict copy of edits); a file that isn't synced here stays local and is never uploaded.
	 */
	private async onReadOnlyChange(vp: string): Promise<void> {
		const rel = this.toRel(vp);
		if (rel === null) return;
		const e = this.entryByPath(rel) ?? this.tombstonedAt(rel);
		const k = canonicalPath(rel);
		for (const [id, b] of Object.entries(this.state.baselines)) if (canonicalPath(b.path) === k || canonicalPath(b.path).startsWith(k + "/")) this.touch(id);
		if (e) return this.touch(e.id);
		if ((await this.vault.size(vp)) !== null && !this.localOnly.has(vp)) {
			this.addLocalOnly(vp, "view-only");
			this.notices.emit({
				kind: "preserved",
				message: `"${vp}" is in a shared folder that is view-only for you, so it stays on this device only.`,
				paths: [vp],
				batch: { key: "view-only", summary: (n) => `${n} files are in a shared folder that is view-only for you, so they stay on this device only.` },
			});
		}
	}

	private onVaultEvent(ev: VaultEvent) {
		if (this.stopped) return;
		if (!this.ready) {
			// Before the startup reconcile finishes: keep the event (e.g. the user typing or renaming
			// during startup) and apply it at the right point, rather than losing it. A path it
			// removes is marked now, so the reconcile doesn't read it as "deleted while closed".
			if (this.early.length < 10_000) this.early.push(ev);
			const gone = ev.type === "delete" ? ev.path : ev.type === "rename" ? ev.oldPath : null;
			if (gone) this.earlyGone.add(gone);
			return;
		}
		this.dispatchEvent(ev);
	}

	/** Is a local delete/move of this path (or of entry `id`) waiting to be handled? */
	private removedLocally(vp: string, id?: string): boolean {
		return this.goingAway.has(vp) || this.earlyGone.has(vp) || (id !== undefined && this.pendingDeletes.has(id));
	}

	private dispatchEvent(ev: VaultEvent) {
		// A local-only file that's gone is forgotten: a new file made at its path later syncs as usual.
		const left = ev.type === "delete" ? ev.path : ev.type === "rename" ? ev.oldPath : null;
		if (left !== null && ev.kind === "file" && this.localOnly.has(left))
			void this.vault.exists(left).then((still) => still || this.dropLocalOnly(left), () => undefined);
		const relevant =
			this.inScope(ev.path, ev.kind) || (ev.type === "rename" && this.inScope(ev.oldPath, ev.kind));
		if (!relevant) {
			// Still consume self-expectations so they don't leak.
			if (ev.type === "delete") this.expectedDeletes.delete(ev.path);
			return;
		}
		const gone = ev.type === "delete" ? ev.path : ev.type === "rename" ? ev.oldPath : null;
		if (gone) this.goingAway.set(gone, (this.goingAway.get(gone) ?? 0) + 1);
		// A failure is reported by the queue; this chain only needs to clean up after it.
		void this.enqueue(() => this.handleVaultEvent(ev))
			.catch(() => undefined)
			.finally(() => {
				if (!gone) return;
				const n = (this.goingAway.get(gone) ?? 1) - 1;
				if (n > 0) this.goingAway.set(gone, n);
				else this.goingAway.delete(gone);
			});
	}

	private async handleVaultEvent(ev: VaultEvent): Promise<void> {
		switch (ev.type) {
			case "create":
			case "modify":
				if (ev.kind === "folder") return this.importNewFolder(ev.path);
				return this.onLocalWrite(ev.path);
			case "delete":
				if (this.expectedDeletes.delete(ev.path)) return;
				// The whole mount folder went away: that unmounts the share here, it doesn't delete
				// the share's files for everyone.
				if (this.opts.mount && !(await this.vault.exists(this.opts.mount))) return;
				if (ev.kind === "file" && (await this.stillHere(ev.path))) return;
				if (this.readOnly) return this.onReadOnlyChange(ev.path);
				return this.onLocalDelete(ev.path, ev.kind);
			case "rename":
				if (this.expectedRenames.get(ev.path) === ev.oldPath) {
					this.expectedRenames.delete(ev.path);
					return;
				}
				if (this.readOnly) {
					await this.onReadOnlyChange(ev.oldPath);
					return this.onReadOnlyChange(ev.path);
				}
				return this.onLocalRename(ev.oldPath, ev.path, ev.kind);
		}
	}

	/**
	 * Is the file a delete event reported still on disk, exactly as last synced? Then nothing was
	 * deleted (a spurious event, e.g. from a scan that couldn't read it). A different file there
	 * (e.g. another note renamed onto the path since) doesn't count: the delete still happened.
	 */
	private async stillHere(vp: string): Promise<boolean> {
		if (!(await this.vault.exists(vp))) return false;
		const rel = this.toRel(vp);
		const e = rel === null ? undefined : this.entryByPath(rel);
		const base = e && this.state.baselines[e.id];
		if (!e || !base || base.path !== e.path) return false;
		return (await this.diskHash(vp, e.kind).catch(() => null)) === base.hash;
	}

	private async onLocalWrite(vp: string): Promise<void> {
		if (this.readOnly) return this.onReadOnlyChange(vp);
		// The entry's own kind decides (a .canvas recorded as a blob before live canvases stays a blob).
		const known = this.toRel(vp) === null ? undefined : this.entryByPath(this.toRel(vp)!);
		const kind = known && known.kind !== "folder" ? known.kind : fileKind(vp);
		if (kind === "blob") return this.onLocalBlobWrite(vp);
		const D = await this.readText(vp);
		const rel = this.toRel(vp)!;
		if (D === null) {
			// Moved/deleted before we got here; let the sweep reconcile whatever is there now.
			const gone = this.entryByPath(rel);
			if (gone) this.touch(gone.id);
			return;
		}
		if (known) this.rewritten(known, rel, fingerprint(D));
		if (this.consumeExpectedWrite(vp, D)) return;
		const e = this.entryByPath(rel);
		if (!e) return this.importNewFile(vp);
		if (!isDocKind(e.kind)) return;
		const model = contentModel(e.kind);
		const doc = await this.space.acquire(e.id);
		try {
			const C = model.read(doc);
			if (model.same(D, C)) {
				await this.setBaseline(e.id, rel, D);
				return;
			}
			if (this.isBound(vp)) {
				// The live editor is authoritative while open. What it saved came from the CRDT (often
				// a moment behind a collaborator's typing): remember it as known, not a local edit.
				this.boundSaves.set(e.id, fingerprint(D));
				return;
			}
			const base = this.state.baselines[e.id];
			if (!base) {
				// We never materialized this entry here: the file on disk is a different file.
				await this.createEntryFor(rel, D, e.kind);
				this.touch(e.id);
				return;
			}
			if (fingerprint(C) === base.hash) {
				// CRDT hasn't moved since disk was last in sync (or no history): disk change is the edit.
				model.write(doc, D, await this.baselineText(e.id, base));
				await this.setBaseline(e.id, rel, D);
				return;
			}
			await this.mergeDiskIntoCrdt(e, vp, doc, D, base);
		} finally {
			this.space.release(e.id);
			if (canonicalPath(rel) !== canonicalPath(e.path)) this.touch(e.id); // a rename is pending
		}
	}

	private async onLocalBlobWrite(vp: string): Promise<void> {
		const rel = this.toRel(vp)!;
		const D = await this.vault.readBinary(vp);
		if (D === null) {
			const gone = this.entryByPath(rel);
			if (gone) this.touch(gone.id);
			return;
		}
		const known = this.entryByPath(rel);
		if (known) this.rewritten(known, rel, bytesFingerprint(D));
		if (this.consumeExpectedHash(vp, bytesFingerprint(D))) return;
		const e = this.entryByPath(rel);
		if (!e) return this.importNewFile(vp);
		if (e.kind !== "blob") return;
		if (!this.state.baselines[e.id] && this.isConfigPath(rel)) {
			// A settings file is known by its path: this is a new version of it, not another file.
			this.setBlobBaseline(e.id, rel, e.blob?.hash ?? "");
			this.touch(e.id);
			return;
		}
		if (!this.state.baselines[e.id]) {
			// We never materialized this entry here: the file on disk is a different file.
			await this.createBlobEntry(rel, D);
			this.touch(e.id);
			return;
		}
		this.touch(e.id); // verifyBlob decides: upload a local edit, or a conflict
	}

	private maxBlobBytes(): number {
		return this.opts.maxBlobBytes?.() ?? DEFAULT_MAX_BLOB_BYTES;
	}

	private warnTooLarge(vp: string, size: number) {
		if (this.tooLarge.has(vp)) return;
		this.tooLarge.add(vp);
		const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
		this.notices.emit({ kind: "error", message: `"${vp}" is ${mb(size)}, over this server's ${mb(this.maxBlobBytes())} limit, so it isn't synced.`, paths: [vp] });
	}

	/** Track a local non-Markdown file as a new entry; its upload happens in verifyBlob. */
	private async createBlobEntry(rel: string, D: Uint8Array): Promise<void> {
		if (D.length > this.maxBlobBytes()) return this.warnTooLarge(this.toVault(rel), D.length);
		await this.ensureFolderEntries(rel);
		const id = randomId();
		this.index.create(id, rel, "blob", LOCAL_ORIGIN);
		this.setBlobBaseline(id, rel, bytesFingerprint(D));
		this.applyCollisionRenames();
		this.touch(id);
	}

	private async importNewFile(vp: string): Promise<void> {
		if (this.readOnly) return this.onReadOnlyChange(vp);
		// A file we materialized whose entry was deleted elsewhere is not new: decide delete vs
		// revive (local edits win) instead of creating a duplicate entry.
		const tomb = this.entryByPath(this.toRel(vp)!) ? undefined : this.tombstonedAt(this.toRel(vp)!);
		if (tomb) return this.handleRemoteDelete(tomb, vp);
		if (fileKind(vp) === "blob") {
			const rel = this.toRel(vp)!;
			const existing = this.entryByPath(rel);
			if (existing && this.state.baselines[existing.id]) return this.onLocalBlobWrite(vp);
			if (existing && existing.kind === "blob" && this.isConfigPath(rel)) {
				// A settings file is the same file whichever device wrote it (e.g. a theme just
				// installed here that another device has too): this write is a new version of it.
				this.setBlobBaseline(existing.id, rel, existing.blob?.hash ?? "");
				this.touch(existing.id);
				return;
			}
			const D = await this.vault.readBinary(vp);
			return D === null ? undefined : this.createBlobEntry(rel, D);
		}
		const D = await this.readText(vp);
		if (D === null) return;
		const rel = this.toRel(vp)!;
		const existing = this.entryByPath(rel);
		if (existing && this.state.baselines[existing.id]) return this.onLocalWrite(vp);
		await this.createEntryFor(rel, D);
	}

	/**
	 * Track a local file as a brand-new entry. If the index already has a (never materialized
	 * here) entry at the same path, they are different files: collision resolution renames one.
	 */
	private async createEntryFor(rel: string, D: string, kind: "md" | "canvas" | "blob" | "folder" = fileKind(rel)): Promise<void> {
		const k = kind === "canvas" ? "canvas" : "md";
		await this.ensureFolderEntries(rel);
		const id = randomId();
		const doc = await this.space.acquire(id);
		try {
			try {
				contentModel(k).write(doc, D, null);
			} catch (err) {
				// Not valid canvas JSON (e.g. a half-written file): leave it untracked until it's readable.
				log.warn(`not importing ${rel} yet`, err);
				return;
			}
			this.index.create(id, rel, k, LOCAL_ORIGIN);
			await this.setBaseline(id, rel, D);
		} finally {
			this.space.release(id);
		}
		this.applyCollisionRenames();
	}

	/** Apply deterministic renames for live entries sharing a path, and re-verify them. */
	private applyCollisionRenames(): void {
		const contested = new Map<string, string>();
		if (this.index.hasCollisions())
			for (const r of this.index.resolvePaths().renames) contested.set(r.id, canonicalPath(this.index.get(r.id)?.path ?? ""));
		for (const r of this.resolveCollisions()) {
			const k = contested.get(r.id) ?? "";
			this.touch(r.id);
			// The winner of the contested path must be re-verified too: the loser's file may be the
			// one on disk there and is about to move away.
			for (const e of this.index.liveAt(k)) if (e.id !== r.id) this.touch(e.id);
			for (const id of this.baselinesAt(k)) if (id !== r.id) this.touch(id);
		}
	}

	/** Is `rel` inside the synced Obsidian config folder? Those files are known by their path. */
	private isConfigPath(rel: string): boolean {
		const cfg = this.opts.config;
		return !!cfg && (rel === cfg.dir || rel.startsWith(cfg.dir + "/"));
	}

	/**
	 * Resolve entries that share a path. Normally the loser is renamed "name (id)" so both files
	 * survive. A settings file is identified by its path (Obsidian only reads `app.json`, a
	 * theme's `manifest.json`, …), so there the loser is dropped and the winner's content stays.
	 * Also repairs settings files renamed that way by earlier versions. Returns the renames done.
	 */
	private resolveCollisions(): { id: string; path: string }[] {
		this.repairRenamedConfig();
		const done: { id: string; path: string }[] = [];
		if (!this.index.hasCollisions()) return done;
		for (const r of this.index.resolvePaths().renames) {
			let e = this.index.get(r.id);
			if (e && e.kind === "blob" && this.isConfigPath(e.path) && e.blob) {
				// The id order picked an empty placeholder (upload never finished) over a real copy:
				// drop the placeholder instead.
				const k = canonicalPath(e.path);
				const empty = this.index.live().find((o) => o.id !== e!.id && o.kind === "blob" && !o.blob && canonicalPath(o.path) === k);
				if (empty) e = empty;
			}
			if (e && e.kind !== "folder" && this.isConfigPath(e.path)) {
				// Its file (if this device wrote it) is the one at the contested path, which the
				// winner now owns: forget it rather than delete it; the winner's verify replaces it.
				this.dropBaseline(e.id);
				this.index.tombstone(e.id, LOCAL_ORIGIN);
				for (const w of this.index.live()) if (canonicalPath(w.path) === canonicalPath(e.path)) this.touch(w.id);
				continue;
			}
			this.index.setPath(r.id, r.path, LOCAL_ORIGIN);
			done.push(r);
		}
		return done;
	}

	/** Undo "name (id).ext" renames of settings files (0.3.x renamed colliding ones). */
	private repairRenamedConfig(): void {
		if (!this.opts.config) return;
		for (const e of this.index.suffixedEntries()) {
			if (e.kind === "folder" || !this.isConfigPath(e.path)) continue;
			const m = /^(.*) \(([A-Za-z0-9_-]{6})\)(\.[^./]*)?$/.exec(e.path);
			if (!m || m[2] !== e.id.slice(0, 6)) continue;
			const original = m[1] + (m[3] ?? "");
			if (conflictPath(original, e.id) !== e.path) continue;
			const there = this.index.liveAt(original).filter((o) => o.id !== e.id);
			// Only a copy with content counts: an entry whose first upload never finished is an empty
			// placeholder, and must not win over the real file.
			const real = there.filter((o) => o.kind !== "blob" || o.blob);
			if (real.length) this.index.tombstone(e.id, LOCAL_ORIGIN); // a duplicate: the file at the real path stays
			else {
				for (const o of there) this.index.tombstone(o.id, LOCAL_ORIGIN);
				this.index.setPath(e.id, original, LOCAL_ORIGIN); // the only real copy: put it back where Obsidian looks
			}
			this.touch(e.id);
		}
	}

	/** A deleted entry we last materialized at `rel` (its remote delete not yet applied here). */
	private tombstonedAt(rel: string): Entry | undefined {
		for (const id of this.baselinesAt(canonicalPath(rel))) {
			const e = this.index.get(id);
			if (e?.deleted) return e;
		}
		return undefined;
	}

	private async importNewFolder(vp: string): Promise<void> {
		if (this.readOnly) return;
		const rel = this.toRel(vp)!;
		if (!(await this.vault.exists(vp))) return;
		await this.ensureFolderEntries(rel + "/x");
	}

	/** Ensure folder entries exist for every ancestor of `rel`. */
	private async ensureFolderEntries(rel: string) {
		const parts = rel.split("/");
		for (let i = 1; i < parts.length; i++) {
			const dir = parts.slice(0, i).join("/");
			if (this.index.ownerOf(dir)) continue;
			const tomb = this.index.all().find((e) => e.deleted && e.kind === "folder" && canonicalPath(e.path) === canonicalPath(dir));
			if (tomb) this.index.revive(tomb.id, dir, LOCAL_ORIGIN);
			else this.index.create(randomId(), dir, "folder", LOCAL_ORIGIN);
		}
	}

	/** A file or folder was deleted here: its delete waits for the delete window (`flushDeletes`). */
	private async onLocalDelete(vp: string, kind: "file" | "folder"): Promise<void> {
		const rel = this.toRel(vp)!;
		const e = this.entryByPath(rel);
		const tomb = kind === "file" ? this.tombstonedAt(rel) : undefined;
		if (tomb && (!e || !this.state.baselines[e.id])) {
			// The file was one deleted on another device too (that delete not yet applied here), not
			// the one now at its path elsewhere (which this device hasn't written yet): nothing to send.
			this.heldRemote.delete(tomb.id);
			this.dropBaseline(tomb.id);
			return;
		}
		const ids = e ? [e.id] : [];
		if (kind === "folder" || e?.kind === "folder") {
			const prefix = canonicalPath(rel) + "/";
			for (const c of this.index.live()) if (canonicalPath(c.path).startsWith(prefix)) ids.push(c.id);
		}
		if (ids.every((id) => this.index.get(id)?.kind === "folder")) {
			// Only (empty) folders: nothing to count or hold, and other devices only remove a folder
			// that's empty there too.
			return this.deleteEntries(ids.map((id) => this.index.get(id)!), false);
		}
		for (const id of ids) {
			this.pendingDeletes.add(id);
			this.heldLocal.delete(id);
		}
		if (ids.length) this.scheduleDeleteFlush();
	}

	// ───────────── delete guards ─────────────

	private get guards(): DeleteGuards {
		return { ...DEFAULT_DELETE_GUARDS, ...this.opts.guards };
	}

	/** Where an entry's file is on this device: where it was last put, else its index path. */
	private placeOf(e: Entry): string {
		return this.toVault(this.state.baselines[e.id]?.path ?? e.path);
	}

	/** A timer for `fn` after `windowMs` without another call, or 3× that after the first call at most. */
	private debounce(timer: ReturnType<typeof setTimeout> | null, ends: number, fn: () => void): [ReturnType<typeof setTimeout>, number] {
		const now = Date.now();
		const w = this.guards.windowMs;
		if (timer) clearTimeout(timer);
		else ends = now + 3 * w;
		return [setTimeout(fn, Math.max(0, Math.min(w, ends - now))), ends];
	}

	private scheduleDeleteFlush() {
		if (this.stopped) return;
		[this.deleteTimer, this.deleteWindowEnds] = this.debounce(this.deleteTimer, this.deleteWindowEnds, () => {
			this.deleteTimer = null;
			void this.enqueue(() => this.flushDeletes());
		});
	}

	/**
	 * Apply the local deletes collected over the delete window, except:
	 * - a file that's on disk again by now wasn't deleted (a listing that missed it for a moment, or
	 *   a delete and re-create): it's left as it is;
	 * - a plugin's code that went missing while the plugin is still installed is restored
	 *   (`pluginCodeKept`);
	 * - too many files at once (`tooMany`) are held, on this device only, until the person applies
	 *   the deletes ("Apply changes…", `forceReconcile`) or gets the files back (`restoreMissing`).
	 */
	private async flushDeletes(): Promise<void> {
		const ids = [...this.pendingDeletes];
		this.pendingDeletes.clear();
		const go: Entry[] = [];
		for (const id of ids) {
			const e = this.index.get(id);
			if (!e || e.deleted) continue;
			const vp = this.placeOf(e);
			if (await this.vault.exists(vp)) {
				if (e.kind !== "folder") this.touch(id);
				continue;
			}
			if (e.kind !== "folder" && (await this.pluginCodeKept(e))) {
				log.warn(`${vp} went missing but its plugin is still installed: restoring it rather than deleting it everywhere`);
				this.touch(id);
				continue;
			}
			go.push(e);
		}
		if (!go.length) return;
		const files = go.filter((e) => e.kind !== "folder");
		if (this.tooMany(files)) {
			for (const e of go) this.heldLocal.add(e.id);
			const settings = files.filter((e) => this.isConfigPath(e.path)).length;
			log.warn(`${files.length} files were deleted at once (${settings} settings files): holding the deletes until confirmed`);
			this.notices.emit({
				kind: "brake",
				message: `Sync paused: ${files.length} files${settingsNote(settings, files.length)} were deleted on this device at once, so they weren't deleted on your other devices. If you meant to delete them, choose "Apply changes…". To get them back, choose "Restore missing files".`,
			});
			this.heldChanged.emit();
			return;
		}
		this.deleteEntries(go, false);
	}

	/** Tombstone these entries (in one index change) and forget their files here. */
	private deleteEntries(entries: Entry[], confirmed: boolean) {
		if (!entries.length) return;
		this.index.ydoc.transact(() => {
			for (const e of entries) {
				this.index.tombstone(e.id, LOCAL_ORIGIN, confirmed);
				this.dropBaseline(e.id);
			}
		}, LOCAL_ORIGIN);
	}

	/** Was this entry deleted here, its delete waiting or held? */
	private deleting(id: string): boolean {
		return this.pendingDeletes.has(id) || this.heldLocal.has(id);
	}

	/**
	 * A file was written at `rel`, where entry `e` has a delete waiting or held. The same file back
	 * (as last synced, or a settings file, which is known by its path) isn't deleted after all, nor
	 * is one whose delete is held (the person hasn't decided yet): it's an edit. Anything else is a
	 * new file made after the delete, which is applied first.
	 */
	private rewritten(e: Entry, rel: string, hash: string) {
		if (this.heldLocal.delete(e.id)) return;
		if (!this.pendingDeletes.has(e.id)) return;
		this.pendingDeletes.delete(e.id);
		if (this.isConfigPath(rel) || this.state.baselines[e.id]?.hash === hash) return;
		this.deleteEntries([e], false);
	}

	/** Apply waiting deletes at or under `rel` now: a rename is about to put something there. */
	private settleDeletesAt(rel: string) {
		if (!this.pendingDeletes.size) return;
		const k = canonicalPath(rel);
		const go: Entry[] = [];
		for (const id of this.pendingDeletes) {
			const e = this.index.get(id);
			if (!e || e.deleted) continue;
			const p = canonicalPath(this.state.baselines[id]?.path ?? e.path);
			if (p === k || p.startsWith(k + "/")) go.push(e);
		}
		for (const e of go) this.pendingDeletes.delete(e.id);
		this.deleteEntries(go, false);
	}

	/** Settings files this device has synced (live, or deleted elsewhere but not yet here). */
	private syncedSettings(): number {
		let n = 0;
		for (const id of Object.keys(this.state.baselines)) {
			const e = this.index.get(id);
			if (e && e.kind !== "folder" && this.isConfigPath(e.path)) n++;
		}
		return n;
	}

	/** Are `files` files deleted together (`settings` of them settings files) more than may go without asking? */
	private tooManyCount(files: number, settings: number, settingsSynced: number): boolean {
		const g = this.guards;
		if (files > g.maxFiles || settings > g.maxSettings) return true;
		return settings > g.settingsMajorityMin && settings * 2 > settingsSynced;
	}

	/** Are these files, deleted together, more than may be deleted without asking? */
	private tooMany(files: Entry[]): boolean {
		return this.tooManyCount(files.length, files.filter((e) => this.isConfigPath(e.path)).length, this.syncedSettings());
	}

	/**
	 * Is `e` a community plugin's code (main.js, manifest.json, styles.css) whose plugin is still
	 * installed? Then the file going missing is a glitch, not an uninstall. Installed means: in the
	 * app's own list of installed plugins when the vault adapter can tell (an uninstall updates it;
	 * files vanishing from disk don't); otherwise listed in community-plugins.json, or that file
	 * can't be read (it may have gone missing in the same glitch).
	 */
	private async pluginCodeKept(e: Entry): Promise<boolean> {
		const cfg = this.opts.config;
		if (!this.guards.keepPluginCode || !cfg || !e.path.startsWith(cfg.dir + "/")) return false;
		const m = PLUGIN_CODE.exec(e.path.slice(cfg.dir.length + 1));
		if (!m) return false;
		const installed = this.vault.installedPlugins?.() ?? null;
		if (installed) return installed.includes(m[1]);
		const text = await this.vault.read(this.toVault(`${cfg.dir}/community-plugins.json`)).catch(() => null);
		try {
			const listed: unknown = text === null ? null : JSON.parse(text);
			return !Array.isArray(listed) || listed.includes(m[1]);
		} catch {
			return true;
		}
	}

	/** Deletes from another device this device holds back until the person decides. */
	get heldDeletes(): number {
		return this.heldRemote.size;
	}

	private scheduleIncoming() {
		if (this.stopped || !this.ready) return;
		[this.incomingTimer, this.incomingWindowEnds] = this.debounce(this.incomingTimer, this.incomingWindowEnds, () => {
			this.incomingTimer = null;
			void this.enqueue(() => this.processIncoming());
		});
	}

	/** Entries deleted on another device whose file this device still has (not held back), and where. */
	private incomingDeletes(): [Entry, string][] {
		const out: [Entry, string][] = [];
		for (const [id, b] of Object.entries(this.state.baselines)) {
			const e = this.index.get(id);
			if (e?.deleted && !this.heldRemote.has(id)) out.push([e, this.toVault(b.path)]);
		}
		return out;
	}

	/** Deletes from another device whose apply failed (not waited for again, see `locate`). */
	private stuckIncoming = new Set<string>();

	/**
	 * Apply deletes made on other devices to this device's copies (collected over the delete window,
	 * as they may arrive in several index changes), except those `holdIncoming` holds back.
	 */
	private async processIncoming(): Promise<void> {
		const todo: [Entry, string][] = [];
		for (const [e, vp] of this.incomingDeletes()) {
			if (this.inScope(vp, e.kind === "folder" ? "folder" : "file")) todo.push([e, vp]);
			else this.dropBaseline(e.id); // now inside a share mount (folder converted elsewhere): the share owns the file
		}
		const held = await this.holdIncoming(todo);
		for (const [e, vp] of todo) {
			if (held.has(e.id)) continue;
			try {
				await this.handleRemoteDelete(e, vp);
				this.stuckIncoming.delete(e.id);
			} catch (err) {
				log.warn(`couldn't apply the delete of ${vp}`, err);
				this.stuckIncoming.add(e.id);
				continue;
			}
			if (e.kind !== "folder") this.recentIncoming.push({ at: Date.now(), mtime: e.mtime, settings: this.isConfigPath(e.path) });
		}
		await this.removeDeadFolders();
		for (const id of this.afterIncoming) this.touch(id);
		this.afterIncoming.clear();
	}

	/**
	 * Of these deletes from another device, hold back the ones that would remove too many of this
	 * device's files at once (`tooManyIncoming`), whatever version the other device runs. Only files
	 * still as last synced count (a file changed here since is kept anyway), and not deletes the
	 * person already confirmed on the device that made them. Not in a view-only shared folder: its
	 * files are its owners' to delete, and there's no keeping them for everyone. Returns the ids held.
	 */
	private async holdIncoming(todo: [Entry, string][]): Promise<Set<string>> {
		if (this.readOnly) return new Set();
		const counted: Entry[] = [];
		for (const [e, vp] of todo) {
			if (e.kind === "folder" || e.confirmed) continue;
			if ((await this.diskHash(vp, e.kind).catch(() => null)) === this.state.baselines[e.id]?.hash) counted.push(e);
		}
		if (!counted.length || !this.tooManyIncoming(counted)) return new Set();
		for (const e of counted) this.heldRemote.add(e.id);
		const settings = counted.filter((e) => this.isConfigPath(e.path)).length;
		log.warn(`another device deleted ${counted.length} files at once (${settings} settings files): holding the deletes until confirmed`);
		this.notices.emit({
			kind: "held-deletes",
			message: `${counted.length} files${settingsNote(settings, counted.length)} were deleted on another device at once, so they're kept here for now. Keep your copies to put them back on your other devices too, or apply the deletes here.`,
		});
		this.heldChanged.emit();
		return new Set(counted.map((e) => e.id));
	}

	/**
	 * Would these deletes from another device, with the ones applied here lately, remove too many
	 * files at once (`tooManyCount`)? "At once" goes by when the other device recorded them: the
	 * most recorded within any `INCOMING_SPAN_MS`.
	 */
	private tooManyIncoming(files: Entry[]): boolean {
		const now = Date.now();
		this.recentIncoming = this.recentIncoming.filter((r) => now - r.at < INCOMING_SPAN_MS);
		const synced = this.syncedSettings() + this.recentIncoming.filter((r) => r.settings).length;
		const all = [...this.recentIncoming, ...files.map((e) => ({ mtime: e.mtime, settings: this.isConfigPath(e.path) }))].sort((a, b) => a.mtime - b.mtime);
		let lo = 0;
		let settings = 0;
		for (let hi = 0; hi < all.length; hi++) {
			if (all[hi].settings) settings++;
			for (; all[hi].mtime - all[lo].mtime > INCOMING_SPAN_MS; lo++) if (all[lo].settings) settings--;
			if (this.tooManyCount(hi - lo + 1, settings, synced)) return true;
		}
		return false;
	}

	/** Apply the deletes from another device held back here (the person confirmed them). */
	applyHeldDeletes(): Promise<void> {
		return this.enqueue(async () => {
			const ids = [...this.heldRemote];
			this.heldRemote.clear();
			for (const id of ids) {
				const e = this.index.get(id);
				const b = this.state.baselines[id];
				if (e?.deleted && b) await this.handleRemoteDelete(e, this.toVault(b.path));
			}
			await this.removeDeadFolders();
			this.heldChanged.emit();
			await this.saveState();
		});
	}

	/**
	 * Keep this device's copies of the files whose deletes from another device were held back: they
	 * come back to life, so the other devices get them back too. Returns how many.
	 */
	keepHeldFiles(): Promise<number> {
		return this.enqueue(async () => {
			const ids = [...this.heldRemote];
			this.heldRemote.clear();
			let n = 0;
			for (const id of ids) {
				const e = this.index.get(id);
				const b = this.state.baselines[id];
				if (!e?.deleted || !b) continue;
				if (!(await this.vault.exists(this.toVault(b.path)))) {
					this.dropBaseline(id);
					continue;
				}
				await this.ensureFolderEntries(b.path);
				this.index.revive(id, b.path, LOCAL_ORIGIN);
				this.touch(id);
				n++;
			}
			this.applyCollisionRenames();
			this.heldChanged.emit();
			await this.saveState();
			return n;
		});
	}

	private async onLocalRename(oldVp: string, newVp: string, kind: "file" | "folder"): Promise<void> {
		const oldIn = this.inScope(oldVp, kind) || (this.toRel(oldVp) !== null && this.entryByPath(this.toRel(oldVp)!) !== undefined);
		const newIn = this.inScope(newVp, kind);
		const oldRel = this.toRel(oldVp);
		const newRel = this.toRel(newVp);
		if (newRel !== null) this.settleDeletesAt(newRel);
		const e = oldRel ? this.entryByPath(oldRel) : undefined;
		if (!e) {
			if (newIn && newRel && this.entryByPath(newRel)) return; // already moved (e.g. child of a renamed folder)
			if (newIn) return kind === "folder" ? this.importFolderTree(newVp) : this.importNewFile(newVp);
			return;
		}
		if (kind === "file" && e.kind !== "folder" && newRel !== null && fileKind(newRel) !== e.kind) {
			// The extension changed between Markdown and other: a different kind of entry.
			if (oldIn) await this.onLocalDelete(oldVp, kind);
			if (newIn) await this.importNewFile(newVp);
			return;
		}
		if (!newIn || newRel === null) {
			// Moved out of the synced area: treat as delete.
			if (oldIn) return this.onLocalDelete(oldVp, kind);
			return;
		}
		await this.ensureFolderEntries(newRel);
		const movedIds: string[] = [e.id];
		this.index.ydoc.transact(() => {
			this.index.setPath(e.id, newRel, LOCAL_ORIGIN);
			const b = this.state.baselines[e.id];
			if (b) this.putBaseline(e.id, { ...b, path: newRel });
			if (kind === "folder" || e.kind === "folder") {
				const prefix = canonicalPath(oldRel!) + "/";
				for (const c of this.index.live()) {
					if (!canonicalPath(c.path).startsWith(prefix)) continue;
					const moved = newRel + c.path.slice(oldRel!.length);
					this.index.setPath(c.id, moved, LOCAL_ORIGIN);
					movedIds.push(c.id);
					const cb = this.state.baselines[c.id];
					if (cb) this.putBaseline(c.id, { ...cb, path: moved });
				}
			}
		}, LOCAL_ORIGIN);
		this.scheduleStateSave();
		for (const id of movedIds) if (this.index.get(id)?.kind !== "folder") this.touch(id);
	}

	private async importFolderTree(vp: string) {
		await this.importNewFolder(vp);
		const prefix = vp + "/";
		for (const item of await this.vault.list()) {
			if (!item.path.startsWith(prefix) || !this.inScope(item.path, item.kind)) continue;
			if (item.kind === "folder") await this.importNewFolder(item.path);
			else await this.importNewFile(item.path);
		}
	}

	// ───────────── remote changes ─────────────

	private scheduleIndexReconcile() {
		if (!this.ready || this.indexTimer) return;
		this.indexTimer = setTimeout(() => {
			this.indexTimer = null;
			void this.enqueue(() => this.applyRemoteIndex());
		}, 50);
	}

	/** Apply remote index changes: creates, renames, deletes. */
	private async applyRemoteIndex(): Promise<void> {
		const renames = this.resolveCollisions();
		const { byPath } = this.index.resolvePaths();
		this.releaseKept(byPath.values());
		const folders = [...byPath.values()]
			.filter((e) => e.kind === "folder" && this.inScope(this.toVault(e.path), "folder"))
			.sort((a, b) => a.path.length - b.path.length);
		for (const f of folders) {
			const vp = this.toVault(f.path);
			if (this.deleting(f.id)) continue; // deleted here, not yet everywhere
			if (!(await this.vault.exists(vp))) await this.vault.mkdir(vp);
		}
		for (const r of renames) this.touch(r.id);
		for (const e of byPath.values()) {
			if (e.kind === "folder" || !this.inScope(this.toVault(e.path), "file")) continue;
			const base = this.state.baselines[e.id];
			if (e.kind === "blob") {
				if (!base || base.path !== e.path || (e.blob && e.blob.hash !== base.hash)) this.touch(e.id);
				continue;
			}
			if (!base) this.fetchRemote(e.id); // new file from elsewhere
			else if (base.path !== e.path) this.touch(e.id); // renamed elsewhere
		}
		// Held deletes the entry came back from (revived elsewhere) are no longer held.
		let released = false;
		for (const id of this.heldRemote)
			if (!this.index.get(id)?.deleted || !this.state.baselines[id]) released = this.heldRemote.delete(id) || released;
		if (released) this.heldChanged.emit();
		// Deletes are applied once the delete window closes (they're counted together first).
		if (this.incomingDeletes().length) this.scheduleIncoming();
		await this.removeDeadFolders();
	}

	/** Remove folders tombstoned remotely, deepest first, only if empty. */
	private async removeDeadFolders(): Promise<void> {
		const { byPath } = this.index.resolvePaths();
		const deadFolders = this.index
			.all()
			.filter((e) => e.deleted && e.kind === "folder" && !byPath.has(canonicalPath(e.path)))
			.sort((a, b) => b.path.length - a.path.length);
		for (const f of deadFolders) {
			const vp = this.toVault(f.path);
			// Never touch a folder that isn't ours (e.g. the root space's tombstone for a folder that
			// became a share: removing it while empty would unmount the share).
			if (!this.inScope(vp, "folder")) continue;
			if (this.opts.excluded?.().some((m) => m === vp || m.startsWith(vp + "/"))) continue;
			if (!(await this.vault.exists(vp))) continue;
			const prefix = vp + "/";
			const items = await this.vault.list();
			if (items.some((i) => i.path.startsWith(prefix))) continue;
			try {
				await this.selfRemove(vp);
			} catch (err) {
				log.debug("folder remove failed", err);
			}
		}
	}

	private async handleRemoteDelete(e: Entry, vp: string): Promise<void> {
		// Another live entry now owns this path (e.g. a duplicate of it was removed): the file is
		// that entry's, not this one's to delete. Forget this one; the owner's verify keeps it right.
		const rel = this.toRel(vp);
		const owner = rel === null ? undefined : this.entryByPath(rel);
		// Only if the owner's own file is here: an entry just renamed onto this path (its file still
		// at the old one) must not inherit the deleted note's file.
		const ownerBase = owner ? this.state.baselines[owner.id] : undefined;
		if (owner && owner.id !== e.id && !owner.deleted && ownerBase && canonicalPath(ownerBase.path) === canonicalPath(rel!)) {
			this.dropBaseline(e.id);
			this.touch(owner.id);
			return;
		}
		const base = this.state.baselines[e.id];
		const dh = await this.diskHash(vp, e.kind);
		if (base && dh === base.hash && this.heldRemote.has(e.id)) return; // held back (see holdIncoming)
		if (this.heldRemote.delete(e.id)) this.heldChanged.emit();
		if (dh === null) {
			this.dropBaseline(e.id);
			return;
		}
		if (base && dh === base.hash) {
			if (this.brakeEngaged) return;
			const unseen = e.kind === "blob" && e.blob?.hash !== base.hash && !(e.prev ?? []).some((r) => r.hash === base.hash);
			if (unseen && rel !== null && this.isConfigPath(rel)) {
				// A settings file: a copy beside it would be clutter; keep a local safety copy instead.
				const cur = await this.vault.readBinary(vp);
				if (cur) await this.backup(vp, cur);
			} else if (unseen) {
				// Our version is in none of the entry's versions: it was recorded at the same moment as
				// another device's and lost that race, so whoever deleted the file never saw it. Keep it.
				let p = this.conflictCopyPath(vp, 1);
				for (let i = 2; await this.vault.exists(p); i++) p = this.conflictCopyPath(vp, i);
				this.addLocalOnly(p, "conflict-copy");
				await this.selfRename(vp, p);
				this.dropBaseline(e.id);
				this.notices.emit({
					kind: "preserved",
					message: `"${vp}" was deleted on another device before your version of it synced, so yours is kept as "${p}".`,
					paths: [vp, p],
					batch: { key: "deleted-kept-copy", summary: (n) => `${n} files were deleted on another device before your versions of them synced, so yours are kept as copies.` },
				});
				return;
			}
			await this.selfRemove(vp);
			this.dropBaseline(e.id);
			// Its folder may be a leftover too (a folder renamed and then deleted elsewhere).
			const parts = vp.split("/");
			for (let i = parts.length - 1; i > 0; i--) this.vacated.add(parts.slice(0, i).join("/"));
			return;
		}
		if (base && e.kind === "blob") {
			// Local edits since last sync beat the remote delete: revive; verifyBlob uploads them.
			this.index.revive(e.id, this.toRel(vp)!, LOCAL_ORIGIN);
			this.touch(e.id);
			this.notices.emit(keptAfterDelete(vp));
			return;
		}
		const D = (await this.readText(vp)) ?? "";
		if (base) {
			// Local edits since last sync beat the remote delete: revive.
			const rel = this.toRel(vp)!;
			this.index.revive(e.id, rel, LOCAL_ORIGIN);
			const doc = await this.space.acquire(e.id);
			try {
				try {
					contentModel(e.kind).write(doc, D, await this.baselineText(e.id, base));
				} catch (err) {
					log.warn(`could not import ${vp}`, err);
				}
				await this.setBaseline(e.id, rel, D);
			} finally {
				this.space.release(e.id);
			}
			this.notices.emit(keptAfterDelete(vp));
			return;
		}
		// Unknown baseline: preserve locally without reviving (the user can sync it again).
		this.addLocalOnly(vp, "kept-after-delete");
		this.notices.emit({
			kind: "preserved",
			message: `"${vp}" was deleted on another device; your copy is kept here but no longer syncs. To sync it again, choose "Review…" in Tezca's settings.`,
			paths: [vp],
			batch: {
				key: "deleted-unsynced",
				summary: (n) => `${n} files were deleted on another device; your copies are kept here but no longer sync. To sync them again, choose "Review…" in Tezca's settings.`,
			},
		});
	}

	/** A file doc has (or may have) newer remote content: sync it and write it to disk. */
	fetchRemote(docId: string): void {
		if (this.stopped) return;
		void (async () => {
			await this.space.acquireSynced(docId);
			try {
				this.scheduleWrite(docId);
			} finally {
				this.space.release(docId);
			}
		})().catch((e) => log.warn("fetchRemote failed", e));
	}

	/** Request that a file's disk copy be verified against (and brought in line with) its CRDT. */
	scheduleWrite(docId: string): void {
		this.touch(docId);
	}

	private touchPath(vaultPath: string): void {
		const rel = this.toRel(vaultPath);
		const e = rel === null ? undefined : this.entryByPath(rel);
		if (e) this.touch(e.id);
	}

	private touch(id: string): void {
		if (id === INDEX_DOC || this.stopped) return;
		this.touched.add(id);
		if (!this.ready) return;
		if (this.sweepTimer) clearTimeout(this.sweepTimer);
		this.sweepTimer = setTimeout(() => {
			this.sweepTimer = null;
			// Renames first, so a moved file vacates its old path before anything else claims it.
			const moving = (id: string) => {
				const b = this.state.baselines[id];
				const e = this.index.get(id);
				return b && e && b.path !== e.path ? 0 : 1;
			};
			const ids = [...this.touched].sort((a, b) => moving(a) - moving(b));
			this.touched.clear();
			void this.enqueue(async () => {
				this.applyCollisionRenames();
				for (const id of ids) {
					try {
						await this.verifyFile(id);
						this.failing.delete(id);
					} catch (e) {
						if (e instanceof DiskChanged) this.touch(id);
						else this.verifyFailed(id, e);
					}
				}
				await this.removeVacatedFolders();
			});
		}, SWEEP_DEBOUNCE_MS);
	}

	/**
	 * A file couldn't be verified (e.g. a name the OS refuses, a locked file, a full disk): retry it
	 * later, and tell the user once (not on every retry) until it succeeds.
	 */
	private verifyFailed(id: string, e: unknown): void {
		const entry = this.index.get(id);
		const vp = entry ? this.toVault(entry.path) : id;
		log.warn(`could not sync ${vp}`, e);
		if (!this.failing.has(id)) {
			this.failing.add(id);
			this.notices.emit({ kind: "error", message: `Couldn't sync "${vp}" (${String(e)}). Tezca will keep retrying.`, paths: [vp] });
		}
		this.scheduleRetry(id);
	}

	/**
	 * Bring one live file's disk copy and CRDT into agreement. Runs from the serial queue after
	 * pending vault events, so it sees post-event state. Never deletes; deletions come from events.
	 */
	private async verifyFile(id: string): Promise<void> {
		const e = this.index.get(id);
		if (e?.kind === "blob") return this.verifyBlob(id);
		if (!e || e.deleted || !isDocKind(e.kind)) return;
		const vp = this.toVault(e.path);
		// An open editor keeps its file in step, except for viewers: their editor refuses outside
		// changes, so the file on disk is restored here.
		if (this.isBound(vp) && !this.readOnly) return;
		const base = await this.locate(e);
		if (base === false) return;
		const doc = base ? await this.space.acquire(id) : await this.space.acquireSynced(id);
		try {
			const model = contentModel(e.kind);
			const C = model.read(doc);
			const D = await this.readText(vp);
			if (D !== null && model.same(D, C)) {
				await this.setBaseline(id, e.path, D);
				return;
			}
			if (D === null) {
				if (this.removedLocally(vp, id)) return; // a local delete/move of this file is queued
				await this.selfWrite(vp, C, null);
				await this.setBaseline(id, e.path, C);
				return;
			}
			if (this.readOnly) {
				// View-only: the synced version wins; keep a local edit as a conflict copy.
				if (fingerprint(D) !== base?.hash) await this.writeConflictCopy(vp, D, "This shared folder is view-only for you");
				await this.selfWrite(vp, C, D);
				await this.setBaseline(id, e.path, C);
				return;
			}
			if (!base) {
				if (!doc.isSynced) return this.scheduleRetry(id); // decide once the synced text is here
				await this.writeConflictCopy(vp, D, "A different local file existed at this path");
				await this.selfWrite(vp, C, D);
				await this.setBaseline(id, e.path, C);
				return;
			}
			const dh = fingerprint(D);
			if (dh === base.hash) {
				await this.selfWrite(vp, C, D); // disk is stale
				await this.setBaseline(id, e.path, C);
				return;
			}
			if (fingerprint(C) === base.hash) {
				model.write(doc, D, await this.baselineText(id, base)); // unimported local edit
				await this.setBaseline(id, e.path, D);
				return;
			}
			await this.mergeDiskIntoCrdt(e, vp, doc, D, base);
		} finally {
			this.space.release(id);
		}
	}

	/**
	 * Shared verify prelude: make sure `e` owns its path, follow a rename made elsewhere, and wait
	 * for any other tracked file still sitting at the path to move away. Returns the (updated)
	 * baseline, or false if verification should stop for now.
	 */
	private async locate(e: Entry): Promise<Baseline | undefined | false> {
		const id = e.id;
		if (!this.inScope(this.toVault(e.path), "file")) return false;
		if (this.index.ownerOf(e.path)?.id !== id) return false;
		const vp = this.toVault(e.path);
		let base = this.state.baselines[id];
		// Follow a rename made elsewhere.
		if (base && base.path !== e.path) {
			const oldVp = this.toVault(base.path);
			// Move the old file only if it is still ours: unchanged since last sync, or exactly this
			// entry's own local edit that is still being uploaded (leaving that behind would orphan it).
			const oldHash = await this.diskHash(oldVp, e.kind);
			let ours = oldHash !== null && (oldHash === base.hash || oldHash === this.unsyncedBlob.get(id));
			// Or its text is already in the CRDT: saved by an open editor (whose text comes from the
			// CRDT, but may trail a collaborator's typing so the last-synced state lags), or the same
			// as the current text. Nothing in it would be lost, so it is no local edit to keep apart.
			let inCrdt: string | null = null;
			if (!ours && oldHash !== null && isDocKind(e.kind)) {
				const t = await this.readText(oldVp);
				if (t !== null && (fingerprint(t) === this.boundSaves.get(id) || this.isBound(oldVp) || (await this.sameAsCrdt(e, t)))) {
					ours = true;
					inCrdt = t;
				}
			}
			// Another file at the new path isn't this entry's: make room (or wait) rather than adopt it.
			if (ours && canonicalPath(base.path) !== canonicalPath(e.path) && !(await this.clearRenameTarget(e, vp, oldVp))) {
				this.touch(id);
				return false;
			}
			let movedOld = false;
			if (ours && !(await this.vault.exists(vp))) {
				await this.selfRename(oldVp, vp);
				movedOld = true;
			} else if (oldHash !== null) {
				// A local edit not yet synced raced the rename. Keep it as a file of its own, under a
				// name nobody can confuse with the old path (other devices still resolve that rename
				// there), and tell the user.
				const copy = await this.siblingPath(oldVp, `edited on ${this.opts.deviceName}`);
				void this.enqueue(async () => {
					if (!(await this.vault.exists(oldVp)) || (await this.vault.exists(copy))) return;
					this.forgetPeek(oldVp, copy);
					await this.vault.rename(oldVp, copy); // not a self-rename: the event imports it
					this.notices.emit({
						kind: "conflict",
						message: `"${oldVp}" was renamed on another device while you were editing it; your edit is kept as "${copy}"`,
						paths: [vp, copy],
					});
				});
			}
			base = { ...base, path: e.path };
			this.putBaseline(id, base);
			this.scheduleStateSave();
			if (movedOld && inCrdt !== null) {
				// The moved file holds text the CRDT already has: it's the new common ancestor.
				await this.setBaseline(id, e.path, inCrdt);
				base = this.state.baselines[id];
			}
		}
		// Another tracked file still sits at this path (e.g. a collision loser not yet moved away).
		for (const other of this.baselinesAt(canonicalPath(e.path))) {
			if (other === id) continue;
			const oe = this.index.get(other);
			if (oe?.deleted && !this.heldRemote.has(other) && !this.stuckIncoming.has(other) && this.ready) {
				// A file deleted on another device still sits here: that delete is applied first.
				this.afterIncoming.add(id);
				this.scheduleIncoming();
				return false;
			}
			if (oe && !oe.deleted && canonicalPath(oe.path) !== canonicalPath(e.path)) {
				await this.verifyFile(other); // moves it to its new path
			}
			if (canonicalPath(this.state.baselines[other]?.path ?? "") === canonicalPath(e.path) && this.index.get(other) && !this.index.get(other)!.deleted) {
				this.touch(id); // still occupied; retry later
				return false;
			}
		}
		return base;
	}

	/** Entry id → hash of the last text an open editor saved for it (all of it from the CRDT). */
	private boundSaves = new Map<string, string>();

	/** Does `text` match the entry's current CRDT content? */
	private async sameAsCrdt(e: Entry, text: string): Promise<boolean> {
		const doc = await this.space.acquire(e.id);
		try {
			const model = contentModel(e.kind);
			return model.same(text, model.read(doc));
		} finally {
			this.space.release(e.id);
		}
	}

	/** Another entry whose file this device last put at canonical path `k`. */
	private baselineAt(k: string, except: string): string | undefined {
		return this.baselinesAt(k).find((id) => id !== except);
	}

	/** Entries waiting in `clearRenameTarget` for another entry's file to move out of their way. */
	private clearing = new Set<string>();

	/**
	 * A rename made elsewhere moves `e`'s file (now at `oldVp`) to `vp`, but a file is already there.
	 * It isn't `e`'s, so make room: a deleted entry's file, unchanged since it last synced, is
	 * removed (that delete came first); a file whose entry is itself moving away is moved first.
	 * Anything else is kept as a local copy beside it. Returns whether `vp` is now free.
	 */
	private async clearRenameTarget(e: Entry, vp: string, oldVp: string | undefined): Promise<boolean> {
		if (!(await this.vault.exists(vp))) return true;
		const ownerId = this.baselineAt(canonicalPath(e.path), e.id);
		const owner = ownerId === undefined ? null : this.index.get(ownerId);
		if (owner && !owner.deleted) {
			if (canonicalPath(owner.path) === canonicalPath(e.path)) return false; // it does live here: wait for collisions to settle
			if (this.clearing.has(owner.id)) {
				// The two are swapping places: step aside so the other one can move first.
				const base = this.state.baselines[e.id];
				if (!oldVp || !base) return false;
				const tmp = await this.siblingPath(oldVp, "moving");
				await this.selfRename(oldVp, tmp);
				this.putBaseline(e.id, { ...base, path: this.toRel(tmp)! });
				this.scheduleStateSave();
				this.touch(e.id);
				return false;
			}
			this.clearing.add(e.id);
			try {
				await this.verifyFile(owner.id); // moves it to its new path
			} finally {
				this.clearing.delete(e.id);
			}
			return !(await this.vault.exists(vp));
		}
		const ownerBase = ownerId === undefined ? undefined : this.state.baselines[ownerId];
		if (owner && ownerBase && (await this.diskHash(vp, owner.kind)) === ownerBase.hash) {
			if (this.brakeEngaged) return false;
			await this.selfRemove(vp);
			this.dropBaseline(owner.id);
			return true;
		}
		const rel = this.toRel(vp);
		if (rel !== null && this.isConfigPath(rel)) {
			// A settings file is known by its path, so a copy beside it is clutter: the one moving here
			// wins, and the file that was there goes to the local safety copies (selfRemove keeps it).
			if (this.brakeEngaged) return false;
			await this.selfRemove(vp);
			if (ownerId !== undefined) this.dropBaseline(ownerId);
			return true;
		}
		let p = this.conflictCopyPath(vp, 1);
		for (let i = 2; await this.vault.exists(p); i++) p = this.conflictCopyPath(vp, i);
		this.addLocalOnly(p, "conflict-copy");
		await this.selfRename(vp, p);
		if (ownerId !== undefined) this.dropBaseline(ownerId);
		this.notices.emit({
			kind: "conflict",
			message: `"${vp}" was taken by a note renamed on another device: kept the file that was there as "${p}"`,
			paths: [vp, p],
		});
		return true;
	}

	// ───────────── blobs ─────────────

	/**
	 * Bring a blob entry and its disk file into agreement. Like Markdown, but whole-file: a local
	 * edit is uploaded and recorded; a remote version is downloaded and written; when both changed,
	 * the remote version wins and the local one is kept as a local-only conflict copy.
	 * Transfers run outside the queue and re-touch the entry when done.
	 */
	private async verifyBlob(id: string): Promise<void> {
		const e = this.index.get(id);
		if (!e || e.deleted || e.kind !== "blob" || !this.opts.blobs) return;
		const vp = this.toVault(e.path);
		const base = await this.locate(e);
		if (base === false) return;
		const C = e.blob ?? null;
		// The startup reconcile may already know the file's hash; its bytes are then read only if needed.
		let D: Uint8Array | null | undefined;
		let dh = this.takePeek(vp) ?? null;
		if (dh === null) {
			D = await this.vault.readBinary(vp);
			dh = D ? bytesFingerprint(D) : null;
		}
		const bytes = async (): Promise<Uint8Array> => {
			if (D === undefined) {
				D = await this.vault.readBinary(vp);
				if (!D || bytesFingerprint(D) !== dh) throw new DiskChanged(vp);
			}
			return D!;
		};
		if (!C) {
			// First upload still pending: ours (we have the baseline) or another device's.
			if (dh !== null && base && !this.readOnly) await this.commitLocalBlob(e, await bytes(), dh);
			return;
		}
		if (dh === C.hash) {
			this.setBlobBaseline(id, e.path, dh);
			this.uploaded.delete(dh);
			return;
		}
		if (dh === null) {
			if (this.removedLocally(vp, id)) return; // a local delete/move of this file is queued
			await this.writeRemoteBlob(e, C, null);
			return;
		}
		if (this.readOnly) {
			if (!this.downloaded.has(C.id)) return this.startDownload(e.id, C);
			if (dh !== base?.hash) await this.writeConflictCopyBinary(vp, await bytes(), "This shared folder is view-only for you");
			await this.writeRemoteBlob(e, C, dh);
			return;
		}
		if (!base) {
			// A different local file sat at this path: keep it as a conflict copy.
			if (!this.downloaded.has(C.id)) return this.startDownload(e.id, C);
			await this.writeConflictCopyBinary(vp, await bytes(), "A different local file existed at this path");
			await this.writeRemoteBlob(e, C, dh);
			return;
		}
		if (dh === base.hash) {
			// Disk is stale. If our version is nowhere in the entry's history, it was recorded
			// concurrently with the winning one and lost the race: keep it as a conflict copy.
			const known = (e.prev ?? []).some((r) => r.hash === dh);
			if (!known) {
				if (!this.downloaded.has(C.id)) return this.startDownload(e.id, C);
				await this.writeConflictCopyBinary(vp, await bytes(), "This file was changed on another device too");
			}
			await this.writeRemoteBlob(e, C, dh);
			return;
		}
		if (C.hash === base.hash) {
			await this.commitLocalBlob(e, await bytes(), dh); // local edit
			return;
		}
		// Changed on both sides: last writer wins; keep ours locally.
		if (!this.downloaded.has(C.id)) return this.startDownload(e.id, C);
		await this.writeConflictCopyBinary(vp, await bytes(), "This file was changed on another device too");
		await this.writeRemoteBlob(e, C, dh);
	}

	/** Write a downloaded version (compare-and-swap against `expected`), or start its download. */
	private async writeRemoteBlob(e: Entry, C: BlobRef, expected: string | null): Promise<void> {
		const bytes = this.downloaded.get(C.id);
		if (!bytes) return this.startDownload(e.id, C);
		await this.selfWriteBinary(this.toVault(e.path), bytes, expected);
		this.setBlobBaseline(e.id, e.path, C.hash);
		const cfg = this.opts.config;
		if (cfg && e.path.startsWith(cfg.dir + "/"))
			this.notices.emit({ kind: "config", message: `Settings changed on another device (${e.path.slice(cfg.dir.length + 1)}). Reload Obsidian to apply them.`, paths: [e.path] });
	}

	/** Record a local version once uploaded, or start its upload. */
	private async commitLocalBlob(e: Entry, D: Uint8Array, dh: string): Promise<void> {
		if (D.length > this.maxBlobBytes()) return this.warnTooLarge(this.toVault(e.path), D.length);
		const ref = this.uploaded.get(dh);
		if (!ref) {
			this.unsyncedBlob.set(e.id, dh);
			return this.startUpload(e.id, this.toVault(e.path), D, dh);
		}
		this.index.setBlob(e.id, ref, LOCAL_ORIGIN);
		this.setBlobBaseline(e.id, e.path, dh);
		this.uploaded.delete(dh);
		this.unsyncedBlob.delete(e.id);
	}

	/**
	 * Run a transfer once per key; every entry waiting on it is re-verified when it ends. A large
	 * file transfers on its own: encrypting it grows the crypto heap to its size for good, and a few
	 * at once could take hundreds of MB (a lot on a phone).
	 */
	private transfer<T>(key: string, entryId: string, size: number, run: () => Promise<T>, done: (v: T) => void): void {
		const waiting = this.inflight.get(key);
		if (waiting) {
			waiting.add(entryId);
			return;
		}
		const ids = new Set([entryId]);
		this.inflight.set(key, ids);
		void this.transferSlots
			.run(run, size > LARGE_BLOB_BYTES ? BLOB_CONCURRENCY : 1)
			.then((v) => {
				done(v);
				for (const id of ids) this.touch(id);
			})
			.catch((err) => {
				log.warn(`blob transfer ${key} failed; will retry`, err);
				this.warnRejected(key, ids, err);
				for (const id of ids) this.scheduleRetry(id);
			})
			.finally(() => this.inflight.delete(key));
	}

	/** Files the host refused to store, already reported (once each). */
	private rejected = new Set<string>();

	/**
	 * Say so when the host refuses an upload for a reason retrying won't fix soon (a guest's storage
	 * quota is full, or the file is over its limit). It's still retried, in case the limit is raised.
	 */
	private warnRejected(key: string, ids: Set<string>, err: unknown) {
		const status = (err as { status?: number }).status;
		if (!key.startsWith("u:") || (status !== 507 && status !== 413)) return;
		for (const id of ids) {
			const e = this.index.get(id);
			if (!e || this.rejected.has(e.path)) continue;
			this.rejected.add(e.path);
			const why = status === 507 ? "your storage on this server is full" : "it's over this server's size limit";
			this.notices.emit({ kind: "error", message: `"${this.toVault(e.path)}" isn't synced: ${why}. Ask the server's admin for more room.`, paths: [this.toVault(e.path)] });
		}
	}

	private startDownload(entryId: string, ref: BlobRef): void {
		if (this.downloaded.has(ref.id) || !this.opts.blobs) return;
		this.transfer(`d:${ref.id}`, entryId, ref.size, () => this.opts.blobs!.download(this.space, ref), (bytes) => this.cacheDownload(ref.id, bytes));
	}

	/** Keep downloads until written; bounded so a big first sync doesn't hold everything in memory. */
	private cacheDownload(id: string, bytes: Uint8Array) {
		this.downloaded.set(id, bytes);
		this.downloadedBytes += bytes.length;
		for (const [old, b] of this.downloaded) {
			if (this.downloadedBytes <= DOWNLOAD_CACHE_BYTES || old === id) break;
			this.downloaded.delete(old);
			this.downloadedBytes -= b.length;
		}
	}

	private startUpload(entryId: string, vp: string, D: Uint8Array, dh: string): void {
		if (this.uploaded.has(dh) || !this.opts.blobs) return;
		const blobs = this.opts.blobs;
		// A large file isn't held in memory while it waits its turn: it's read again when it goes.
		const held: Uint8Array | null = D.length > LARGE_BLOB_BYTES ? null : D;
		const run = async () => {
			const bytes = held ?? (await this.vault.readBinary(vp));
			if (held === null && (!bytes || bytesFingerprint(bytes) !== dh)) throw new Error(`${vp} changed before it was uploaded`);
			return blobs.upload(this.space, bytes!, dh);
		};
		this.transfer(`u:${dh}`, entryId, D.length, run, (ref) => this.uploaded.set(dh, ref));
	}

	private scheduleRetry(id: string): void {
		if (this.stopped) return;
		this.retryIds.add(id);
		if (this.retryTimer) return;
		this.retryTimer = setTimeout(() => {
			this.retryTimer = null;
			this.retryTransfers();
		}, this.opts.retryMs ?? 30_000);
	}

	/** Retry failed blob transfers now (e.g. after reconnecting). */
	retryTransfers(): void {
		const ids = [...this.retryIds];
		this.retryIds.clear();
		for (const id of ids) this.touch(id);
	}

	/**
	 * Hand a folder over to a share (folder → share conversion): in one index transaction, run
	 * `inTxn` (which adds the mount) and tombstone every entry under the folder, dropping their
	 * baselines but leaving the files on disk for the share's mirror to import.
	 */
	handOver(folder: string, inTxn: () => void): Promise<void> {
		return this.enqueue(async () => {
			const rel = this.toRel(folder);
			if (rel === null) return;
			const k = canonicalPath(rel);
			this.index.ydoc.transact(() => {
				inTxn();
				for (const e of this.index.live()) {
					const ek = canonicalPath(e.path);
					if (ek === k || ek.startsWith(k + "/")) {
						this.index.tombstone(e.id, LOCAL_ORIGIN);
						this.dropBaseline(e.id);
					}
				}
			}, LOCAL_ORIGIN);
			await this.saveState();
		});
	}

	/** Import whatever is on disk under a folder (e.g. after a share there was unmounted). */
	rescan(folder: string): Promise<void> {
		return this.enqueue(async () => {
			if (await this.vault.exists(folder)) await this.importFolderTree(folder);
		});
	}

	/** Revive a deleted entry at its last path and write it back to disk. */
	restoreEntry(id: string): Promise<void> {
		return this.enqueue(async () => {
			const e = this.index.get(id);
			if (!e || !e.deleted) return;
			await this.ensureFolderEntries(e.path);
			for (const dir of folderAncestors(e.path)) {
				const vp = this.toVault(dir);
				if (!(await this.vault.exists(vp))) await this.vault.mkdir(vp);
			}
			this.index.revive(id, e.path, LOCAL_ORIGIN);
			this.applyCollisionRenames();
			this.touch(id);
		});
	}

	/** After an editor closes, make sure disk catches up with the CRDT. */
	afterUnbind(vaultPath: string): void {
		const rel = this.toRel(vaultPath);
		if (rel === null) return;
		const e = this.entryByPath(rel);
		if (e) setTimeout(() => this.scheduleWrite(e.id), 1500);
	}

	/**
	 * Called right before binding an editor: bring the file on disk and its CRDT into agreement
	 * (disk is how local edits arrive), and report both texts.
	 *
	 * The editor's own text is deliberately NOT an input. Obsidian points a view at a new file before
	 * it loads that file's text, so at bind time the editor may still show the previous note; merging
	 * it in once overwrote a note with another note's content. The caller only binds when the editor
	 * shows one of the texts returned here.
	 *
	 * `unresolved`: a local file that was never synced sits at the path, differs from the note's
	 * text, and that text hasn't synced yet, so which one the path keeps isn't decided (verifyFile
	 * waits). The caller must not bind yet: binding would replace the editor's (local) text with the
	 * CRDT's, and the editor would save that over the local file.
	 */
	prepareEditor(docId: string, vaultPath: string): Promise<{ crdt: string; disk: string | null; unresolved: boolean }> {
		return this.enqueue(async () => {
			try {
				await this.verifyFile(docId);
			} catch (e) {
				if (!(e instanceof DiskChanged)) throw e;
			}
			const doc = await this.space.acquire(docId);
			try {
				const crdt = textOf(doc).toString();
				const disk = await this.readText(vaultPath);
				const unresolved = !this.state.baselines[docId] && !doc.isSynced && disk !== null && !MARKDOWN.same(disk, crdt);
				return { crdt, disk, unresolved };
			} finally {
				this.space.release(docId);
			}
		});
	}

	/** Resolve a vault path to its file doc id (live entries only). */
	docIdFor(vaultPath: string): string | null {
		const rel = this.toRel(vaultPath);
		if (rel === null) return null;
		const e = this.entryByPath(rel);
		return e && e.kind === "md" ? e.id : null;
	}

	/** Make sure a file has an entry (e.g. a note opened before its create event was processed). */
	async ensureEntry(vaultPath: string): Promise<string | null> {
		if (!this.inScope(vaultPath, "file")) return null;
		const existing = this.docIdFor(vaultPath);
		if (existing) return existing;
		await this.enqueue(() => this.importNewFile(vaultPath));
		return this.docIdFor(vaultPath);
	}

	get pendingWork(): number {
		return this.queueDepth + this.touched.size + this.pendingDeletes.size + (this.incomingTimer ? 1 : 0);
	}
}

export { REMOTE_ORIGIN };

/** " (all of them settings files)", " (3 of them settings files)" or "". */
function settingsNote(settings: number, of: number): string {
	return settings ? ` (${settings === of ? "all" : settings} of them settings files)` : "";
}

/** "a/b/c.md" → ["a", "a/b"] */
function folderAncestors(rel: string): string[] {
	const parts = rel.split("/");
	return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}
