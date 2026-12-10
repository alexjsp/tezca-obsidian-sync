// DocSync: one encrypted Yjs document synchronised with a host via seq-ordered updates.
import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import type { AwarenessOut, Snapshot, SyncDone, Updates, Ack, SnapshotAck } from "../proto/tezca/v1/sync_pb";
import { ad, open, seal, sigMsg, sign, verify, b64u, SEAL_OVERHEAD } from "./crypto";
import type { SpaceContext } from "./space";
import type { DocRecord } from "./store";
import { Emitter, log } from "./util";

/** Transaction origin for changes that came from the server (must not be re-sent). */
export const REMOTE_ORIGIN = "tezca-remote";
const AWARENESS_REMOTE = "tezca-remote-awareness";

/** Client-side compaction thresholds (see protocol.md). Mutable for tests. */
export const compaction = { updates: 500, bytes: 1024 * 1024 };

/**
 * Largest PushUpdate payload a host accepts (protocol.md "Writes"; MaxUpdate in
 * server/internal/ws/hub.go). Mutable for tests.
 */
export const limits = { maxUpdateBytes: 4 * 1024 * 1024 };

/** Why the host refused a doc's local changes for good (see DocSync.discardLocal). */
export type RejectReason = "too-large" | "quota" | "forbidden" | "refused";

/** What to do with local updates the host refused (see SpaceSync's error handler). */
export type PushOutcome = "retry" | "hold" | RejectReason;

/**
 * Group updates, in order, so each group merges into one update that fits in a PushUpdate.
 * An update over the limit on its own gets a group of its own (the host will refuse it).
 */
export function packUpdates<T>(items: T[], bytesOf: (t: T) => Uint8Array): { items: T[]; merged: Uint8Array }[] {
	const budget = limits.maxUpdateBytes - SEAL_OVERHEAD;
	const out: { items: T[]; merged: Uint8Array }[] = [];
	const emit = (group: T[]) => {
		if (!group.length) return;
		const merged = group.length === 1 ? bytesOf(group[0]) : Y.mergeUpdates(group.map(bytesOf));
		if (merged.length <= budget || group.length === 1) return void out.push({ items: group, merged });
		// Merging made it bigger than its parts suggested: split it.
		const mid = group.length >> 1;
		emit(group.slice(0, mid));
		emit(group.slice(mid));
	};
	let group: T[] = [];
	let size = 0;
	for (const it of items) {
		const n = bytesOf(it).length;
		if (group.length && size + n > budget) {
			emit(group);
			group = [];
			size = 0;
		}
		group.push(it);
		size += n;
	}
	emit(group);
	return out;
}

/**
 * Version snapshots (protocol.md "History"): after local edits, once the doc has been quiet for
 * `quietMs` and the latest snapshot is older than `intervalMs`, take a snapshot. Mutable for tests.
 */
export const versioning = { intervalMs: 60 * 60 * 1000, quietMs: 30_000 };

/** Docs that never get version snapshots. */
const UNVERSIONED = new Set(["index"]);

type Phase = "offline" | "syncing" | "live";

interface PendingEntry {
	update: Uint8Array;
	ref: number | null; // null = not yet sent on the current connection
}

export class DocSync {
	private _ydoc: Y.Doc;
	lastSeq = 0n;
	phase: Phase = "offline";
	/** Fires each time an initial/re-sync completes. */
	readonly synced = new Emitter<void>();
	/** Fires when remote changes were applied (after decrypt). */
	readonly remoteApplied = new Emitter<void>();
	/** Fires when lastSeq changes. */
	readonly seqChanged = new Emitter<bigint>();
	private pending: PendingEntry[] = [];
	private sinceSnapshot = { count: 0, bytes: 0 };
	private snapshotInFlight: number | null = null;
	private saveTimer: ReturnType<typeof setTimeout> | null = null;
	private flushScheduled = false;
	private closed = false;
	private hasSyncedOnce = false;
	private awareness: Awareness | null = null;
	/** Newest key epoch integrated so far (see handleUpdates). */
	private maxEpoch = 0;
	/**
	 * Stopped at an update an unverified key couldn't decrypt. The rest of the feed is ignored
	 * (no resync) until keysChanged() or the next connect fetches it again.
	 */
	private waitingForKey = false;

	/**
	 * Stopped at a snapshot it won't integrate (see handleSnapshot). Like waitingForKey, the rest
	 * of the feed is ignored until keysChanged() or the next connect offers it again, so a refused
	 * snapshot never turns into an endless resync.
	 */
	private rejectedSnapshot = false;

	/**
	 * The space's keys (or what it trusts) changed: fetch again anything we stopped at for want
	 * of the right key, or refused.
	 */
	keysChanged(): void {
		if ((!this.waitingForKey && !this.rejectedSnapshot) || this.closed) return;
		this.resync("keys changed");
	}
	private subscribed = false;
	/** created_at of the latest snapshot the host told us about (unix ms; 0 = none). */
	private lastSnapshotAt = 0;
	/** Local edits have been acked since the latest snapshot. */
	private editedSinceSnapshot = false;
	private versionTimer: ReturnType<typeof setTimeout> | null = null;

	/**
	 * The host refused local changes for good (see discardLocal): the server's state is being
	 * fetched into `doc`, which replaces ydoc once it's complete.
	 */
	private rebuilding: { doc: Y.Doc; reason: RejectReason } | null = null;

	/**
	 * ydoc was replaced by the server's state (see discardLocal). `old` is the doc as it was, with
	 * the local changes the host refused; anything bound to the old ydoc must rebind.
	 */
	readonly replaced = new Emitter<{ old: Y.Doc; reason: RejectReason }>();

	/** Unsent local changes wait for the doc to change again, or the next connect (see holdPending). */
	private pendingHeld = false;

	constructor(
		readonly ctx: SpaceContext,
		readonly docId: string,
	) {
		this._ydoc = new Y.Doc();
		this._ydoc.on("update", this.markDirty);
		this._ydoc.on("update", this.onLocalUpdate);
	}

	/** The doc's CRDT. Replaced (see `replaced`) when the host refuses this device's changes for good. */
	get ydoc(): Y.Doc {
		return this._ydoc;
	}

	/** Where the server's feed goes: the doc being rebuilt while starting over, else ydoc. */
	private get target(): Y.Doc {
		return this.rebuilding?.doc ?? this._ydoc;
	}

	/** Something `save()` persists has changed since the last save (or load). */
	private dirty = false;
	private markDirty = () => {
		this.dirty = true;
	};

	get key(): string {
		return `${this.ctx.spaceId}/${this.docId}`;
	}

	get hasPending(): boolean {
		return this.pending.length > 0;
	}

	get isSynced(): boolean {
		return this.hasSyncedOnce;
	}

	/** Resolves once the doc has completed a sync with the server at least once since load. */
	whenSynced(): Promise<void> {
		if (this.hasSyncedOnce) return Promise.resolve();
		return new Promise((r) => {
			const off = this.synced.on(() => {
				off();
				r();
			});
		});
	}

	async load(): Promise<void> {
		const rec = await this.ctx.store.getDoc(this.key);
		if (!rec) return;
		const dirty = this.dirty;
		this.ydoc.transact(() => {
			if (rec.state.length) Y.applyUpdate(this.ydoc, rec.state, REMOTE_ORIGIN);
			for (const u of rec.pending) Y.applyUpdate(this.ydoc, u, REMOTE_ORIGIN);
		}, REMOTE_ORIGIN);
		this.dirty = dirty; // what was just loaded is what's stored
		this.lastSeq = BigInt(rec.lastSeq);
		this.maxEpoch = rec.maxEpoch ?? 0;
		this.pending = rec.pending.map((u) => ({ update: u, ref: null }));
		if (this.pending.length) this.ctx.notePending(this.docId, true);
	}

	// ───────────── connection lifecycle ─────────────

	/** Called by the space when the connection is (re)authenticated. */
	connect(): void {
		if (this.closed) return;
		for (const p of this.pending) p.ref = null;
		this.pendingHeld = false;
		this.snapshotInFlight = null;
		// The backlog comes again: try it with the keys (and trust) we have now.
		this.waitingForKey = false;
		this.rejectedSnapshot = false;
		this.subscribed = true;
		this.phase = "syncing";
		this.ctx.conn.send({
			case: "subscribe",
			value: { spaceId: this.ctx.spaceId, docId: this.docId, sinceSeq: this.lastSeq },
		});
		// Pushes may be sent before SyncDone: the server orders them after the backlog.
		this.flushPending();
		this.broadcastLocalAwareness();
	}

	disconnected(): void {
		this.phase = "offline";
		this.subscribed = false;
		for (const p of this.pending) p.ref = null;
		this.snapshotInFlight = null;
		if (this.awareness) {
			const remote = [...this.awareness.getStates().keys()].filter((c) => c !== this.ydoc.clientID);
			removeAwarenessStates(this.awareness, remote, AWARENESS_REMOTE);
		}
	}

	private resync(reason: string) {
		log.warn(`resync ${this.key}: ${reason}`);
		this.ctx.conn.send({ case: "unsubscribe", value: { spaceId: this.ctx.spaceId, docId: this.docId } });
		this.connect();
	}

	// ───────────── inbound ─────────────

	handleSnapshot(s: Snapshot): void {
		if (s.baseSeq <= this.lastSeq) return; // we already have everything it covers
		// A snapshot we won't integrate stops the doc where it is: what follows builds on it.
		const refuse = (why: string) => {
			log.warn(`refusing snapshot @${s.baseSeq} of ${this.key}: ${why}; this doc stays as it is until it's offered again`);
			this.rejectedSnapshot = true;
		};
		if (!this.ctx.isWriter(s.author, s.epoch)) return refuse("not from a writer");
		if (!verify(s.author, sigMsg.snapshot(s.spaceId, s.docId, s.baseSeq, s.epoch, s.payload), s.sig)) return refuse("bad signature");
		if (s.epoch < this.maxEpoch) return refuse(`it uses an older key (epoch ${s.epoch} < ${this.maxEpoch})`);
		const allowed = this.ctx.epochAllowed(this.docId, s.epoch, s.baseSeq);
		if (allowed === "reject") return refuse(`written under epoch ${s.epoch} after a newer key took over`);
		if (allowed === "wait") {
			this.waitingForKey = true;
			return;
		}
		try {
			const plain = open(this.ctx.keyFor(s.epoch), s.payload, ad.snapshot(s.spaceId, s.docId, s.epoch));
			Y.applyUpdate(this.target, plain, REMOTE_ORIGIN);
		} catch (e) {
			log.warn(`snapshot decrypt failed on ${this.key}`, e);
			// The key may still be on its way (see handleUpdates): wait for it rather than resyncing.
			if (!this.ctx.keyTrusted(s.epoch)) this.waitingForKey = true;
			else this.rejectedSnapshot = true;
			return;
		}
		this.setSeq(s.baseSeq);
		this.maxEpoch = Math.max(this.maxEpoch, s.epoch);
		this.sinceSnapshot = { count: 0, bytes: 0 };
		if (!this.rebuilding) this.remoteApplied.emit();
		this.scheduleSave();
	}

	handleUpdates(msg: Updates): void {
		// Waiting for a key (or stopped at a refused snapshot): nothing after the point we stopped at
		// can be integrated, and a resync would only fetch it again. keysChanged() (or a reconnect)
		// picks it up.
		if (this.waitingForKey || this.rejectedSnapshot) return;
		let applied = false;
		this.target.transact(() => {
			for (const u of msg.updates) {
				if (u.seq <= this.lastSeq) continue;
				if (u.seq !== this.lastSeq + 1n) {
					this.resync(`gap: have ${this.lastSeq}, got ${u.seq}`);
					return;
				}
				this.setSeq(u.seq);
				this.sinceSnapshot.count++;
				this.sinceSnapshot.bytes += u.payload.length;
				if (!this.ctx.isWriter(u.author, u.epoch)) {
					log.warn(`update ${u.seq} on ${this.key} from non-writer ${b64u(u.author)}, skipping`);
					continue;
				}
				if (!verify(u.author, sigMsg.update(msg.spaceId, msg.docId, u.epoch, u.payload), u.sig)) {
					log.warn(`bad signature on update ${u.seq} of ${this.key}, skipping`);
					continue;
				}
				// After a key rotation nobody writes under the old key any more (the host refuses it),
				// so a newer update under an older epoch can only come from someone who kept the old
				// key, e.g. a removed member working with the host.
				if (u.epoch < this.maxEpoch) {
					log.warn(`update ${u.seq} of ${this.key} uses an older key (epoch ${u.epoch} < ${this.maxEpoch}), skipping`);
					continue;
				}
				// The same, across docs: written under an older epoch after a newer one took over.
				const allowed = this.ctx.epochAllowed(this.docId, u.epoch, u.seq);
				if (allowed === "reject") {
					log.warn(`update ${u.seq} of ${this.key} was written under epoch ${u.epoch} after a newer key took over, skipping`);
					continue;
				}
				if (allowed === "wait") {
					// This device only just trusted a newer key and doesn't yet know where each doc
					// stood then: fetch this again once it does.
					this.setSeq(u.seq - 1n);
					this.waitingForKey = true;
					break;
				}
				try {
					const plain = open(this.ctx.keyFor(u.epoch), u.payload, ad.update(msg.spaceId, msg.docId, u.epoch));
					Y.applyUpdate(this.target, plain, REMOTE_ORIGIN);
					this.maxEpoch = Math.max(this.maxEpoch, u.epoch);
					applied = true;
				} catch (e) {
					if (!this.ctx.keyTrusted(u.epoch)) {
						// The key we hold for this epoch isn't verified (it may be bogus, and the real
						// one is still to come): don't lose the update; fetch it again when keys change.
						log.warn(`can't decrypt update ${u.seq} of ${this.key} yet (unverified key for epoch ${u.epoch}); waiting for keys`);
						this.setSeq(u.seq - 1n);
						this.waitingForKey = true;
						break;
					}
					log.warn(`decrypt failed on update ${u.seq} of ${this.key}`, e);
				}
			}
		}, REMOTE_ORIGIN);
		if (applied && !this.rebuilding) this.remoteApplied.emit();
		this.scheduleSave();
		if (this.phase === "live") this.maybeSnapshot();
	}

	handleSyncDone(d: SyncDone): void {
		this.phase = "live";
		this.sinceSnapshot = { count: d.updatesSinceSnapshot, bytes: Number(d.bytesSinceSnapshot) };
		this.lastSnapshotAt = Number(d.snapshotCreatedAt);
		if (this.waitingForKey) return; // behind on purpose until the key arrives (see keysChanged)
		if (d.latestSeq > this.lastSeq && this.pending.length === 0 && !this.rejectedSnapshot) {
			// Server says there's more than we got — shouldn't happen, but recover.
			this.resync(`syncDone latest ${d.latestSeq} > have ${this.lastSeq}`);
			return;
		}
		if (this.rebuilding) this.finishRebuild();
		this.hasSyncedOnce = true;
		this.synced.emit();
		this.maybeSnapshot();
	}

	handleAck(a: Ack): void {
		// What it acks comes back in the server's state being fetched (see discardLocal).
		if (this.rebuilding) return;
		const idx = this.pending.findIndex((p) => p.ref === a.ref);
		if (idx === -1) return;
		this.pending = this.pending.filter((p) => p.ref !== a.ref);
		this.dirty = true;
		if (a.seq === this.lastSeq + 1n) this.setSeq(a.seq);
		if (!this.pending.length) {
			// (Unless something was typed while saving: that edit is still unsent.)
			void this.save().then(() => {
				if (!this.pending.length) this.ctx.notePending(this.docId, false);
			});
		} else {
			if (a.seq > this.lastSeq + 1n) this.resync(`ack gap: have ${this.lastSeq}, ack ${a.seq}`);
			this.scheduleSave();
		}
		this.sinceSnapshot.count++;
		this.editedSinceSnapshot = true;
		this.scheduleVersion();
		this.maybeSnapshot();
	}

	handleSnapshotAck(a: SnapshotAck): void {
		if (this.snapshotInFlight === a.ref) {
			this.snapshotInFlight = null;
			this.sinceSnapshot = { count: 0, bytes: 0 };
			this.editedSinceSnapshot = false;
			this.lastSnapshotAt = Number(a.createdAt) || Date.now();
		}
	}

	handlePushError(ref: number, outcome: PushOutcome): void {
		if (ref === this.snapshotInFlight) {
			this.snapshotInFlight = null;
			return;
		}
		if (!this.pending.some((p) => p.ref === ref)) return;
		if (outcome === "retry" || outcome === "hold") {
			for (const p of this.pending) if (p.ref === ref) p.ref = null;
			if (outcome === "retry") setTimeout(() => this.flushPending(), 1000);
			return;
		}
		this.discardLocal(outcome);
	}

	/**
	 * The host won't take this doc's local changes (too large, over quota, no longer allowed): what
	 * builds on them couldn't be integrated anywhere else either, so the note would silently stop
	 * converging. Start over from the server's state instead. The doc as it was is handed to
	 * `replaced` once that's here, for the mirror to keep as a conflict copy.
	 *
	 * Not for the index: its entries are the vault's file tree, and dropping them would read as
	 * files deleted. Its refused changes stay pending and are offered again on the next connect.
	 */
	discardLocal(reason: RejectReason): void {
		if (this.rebuilding || this.closed || this.docId === "index") return;
		log.warn(`host refused local changes to ${this.key} (${reason}); starting over from the server's state`);
		// A new Y.Doc gets a new client id: the refused updates' ids must never be reused, since
		// later updates that were accepted may already refer to them.
		this.rebuilding = { doc: new Y.Doc(), reason };
		this.lastSeq = 0n;
		this.maxEpoch = 0;
		this.sinceSnapshot = { count: 0, bytes: 0 };
		this.snapshotInFlight = null;
		this.hasSyncedOnce = false;
		if (this.subscribed) this.resync("starting over from the server's state");
	}

	private finishRebuild() {
		const { doc, reason } = this.rebuilding!;
		this.rebuilding = null;
		const old = this._ydoc;
		old.off("update", this.onLocalUpdate);
		old.off("update", this.markDirty);
		this.releaseAwareness(); // bound to the old doc; editors make a new one when they rebind
		this._ydoc = doc;
		doc.on("update", this.markDirty);
		doc.on("update", this.onLocalUpdate);
		this.pending = [];
		this.dirty = true; // the stored record still holds the old doc
		this.ctx.notePending(this.docId, false);
		void this.save();
		this.replaced.emit({ old, reason });
		this.remoteApplied.emit();
	}

	handleAwareness(a: AwarenessOut): void {
		if (!this.awareness) return;
		try {
			const plain = open(this.ctx.keyFor(a.epoch), a.payload, ad.awareness(a.spaceId, a.docId, a.epoch));
			const known = new Set(this.awareness.getStates().keys());
			applyAwarenessUpdate(this.awareness, plain, AWARENESS_REMOTE);
			// Someone just opened this note: tell them where we are now, rather than leaving them
			// without our cursor until our next periodic renewal (~15s).
			if ([...this.awareness.getStates().keys()].some((c) => !known.has(c))) this.broadcastLocalAwareness();
		} catch (e) {
			log.debug("awareness decrypt failed", e);
		}
	}

	ownsRef(ref: number): boolean {
		return ref === this.snapshotInFlight || this.pending.some((p) => p.ref === ref);
	}

	// ───────────── outbound ─────────────

	private onLocalUpdate = (update: Uint8Array, origin: unknown) => {
		if (origin === REMOTE_ORIGIN || this.closed) return;
		this.pendingHeld = false;
		this.pending.push({ update, ref: null });
		if (this.pending.length === 1) this.ctx.notePending(this.docId, true);
		this.scheduleSave();
		if (!this.flushScheduled) {
			this.flushScheduled = true;
			queueMicrotask(() => {
				this.flushScheduled = false;
				this.flushPending();
			});
		}
	};

	/**
	 * Don't send the unsent local changes until the doc changes again or the next connect: the host
	 * just refused them, and offering the same again right away would only be refused again.
	 */
	holdPending(): void {
		this.pendingHeld = true;
	}

	/** Try sending unsent local updates again (e.g. after a key arrived). */
	retryPush(): void {
		this.flushPending();
	}

	private flushPending() {
		if (!this.subscribed || this.ctx.conn.status !== "online" || !this.ctx.canWrite()) return;
		// Starting over (see discardLocal), or the host is refusing this space's writes for now.
		if (this.rebuilding || this.ctx.writesHeld() || this.pendingHeld) return;
		const unsent = this.pending.filter((p) => p.ref === null);
		if (!unsent.length) return;
		const epoch = this.ctx.currentEpoch();
		if (!this.ctx.hasKey(epoch)) return; // key not received yet; retried after the next space refresh
		// The space has a newer key we don't trust yet: the host would refuse this. Retried once
		// that key is trusted, rather than every second meanwhile.
		if (this.ctx.epochBehind()) return;
		// Each push holds as many unsent updates as fit under the host's limit (a long offline
		// session can add up to more than one push takes). Sent entries collapse into one pending
		// record per push, so acks map 1:1.
		const collapsed = new Map<PendingEntry, PendingEntry | null>();
		for (const { items, merged } of packUpdates(unsent, (p) => p.update)) {
			const payload = seal(this.ctx.keyFor(epoch), merged, ad.update(this.ctx.spaceId, this.docId, epoch));
			const sig = sign(this.ctx.identity, sigMsg.update(this.ctx.spaceId, this.docId, epoch, payload));
			const ref = this.ctx.allocRef(this);
			const ok = this.ctx.conn.send({
				case: "pushUpdate",
				value: { ref, spaceId: this.ctx.spaceId, docId: this.docId, epoch, payload, sig },
			});
			if (!ok) break;
			items.forEach((p, i) => collapsed.set(p, i === 0 ? { update: merged, ref } : null));
		}
		if (!collapsed.size) return;
		this.pending = this.pending.flatMap((p) => {
			const c = collapsed.get(p);
			return c === undefined ? [p] : c ? [c] : [];
		});
	}

	private scheduleVersion() {
		if (UNVERSIONED.has(this.docId) || this.closed) return;
		if (this.versionTimer) clearTimeout(this.versionTimer);
		this.versionTimer = setTimeout(() => {
			this.versionTimer = null;
			this.maybeVersion();
		}, versioning.quietMs);
	}

	/** Take a version snapshot if local edits are due one (see `versioning`). */
	private maybeVersion() {
		if (UNVERSIONED.has(this.docId) || !this.editedSinceSnapshot) return;
		if (Date.now() - this.lastSnapshotAt < versioning.intervalMs) return;
		this.putSnapshot();
	}

	private maybeSnapshot() {
		if (this.sinceSnapshot.count < compaction.updates && this.sinceSnapshot.bytes < compaction.bytes) return;
		this.putSnapshot();
	}

	private putSnapshot() {
		if (this.snapshotInFlight !== null || this.pending.length || this.phase !== "live" || this.rebuilding) return;
		if (!this.ctx.canWrite() || this.lastSeq === 0n || !this.subscribed || !this.ctx.hasKey(this.ctx.currentEpoch()) || this.ctx.epochBehind()) return;
		const epoch = this.ctx.currentEpoch();
		const state = Y.encodeStateAsUpdate(this.ydoc);
		const payload = seal(this.ctx.keyFor(epoch), state, ad.snapshot(this.ctx.spaceId, this.docId, epoch));
		const baseSeq = this.lastSeq;
		const sig = sign(this.ctx.identity, sigMsg.snapshot(this.ctx.spaceId, this.docId, baseSeq, epoch, payload));
		const ref = this.ctx.allocRef(this);
		if (
			this.ctx.conn.send({
				case: "putSnapshot",
				value: { ref, spaceId: this.ctx.spaceId, docId: this.docId, baseSeq, epoch, payload, sig },
			})
		) {
			this.snapshotInFlight = ref;
			log.debug(`snapshot ${this.key} @${baseSeq}`);
		}
	}

	// ───────────── awareness ─────────────

	getAwareness(): Awareness {
		if (!this.awareness) {
			const aw = new Awareness(this.ydoc);
			aw.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
				if (origin === AWARENESS_REMOTE) return;
				const changed = [...added, ...updated, ...removed].filter((c) => c === this.ydoc.clientID);
				if (changed.length) this.sendAwareness(changed);
			});
			this.awareness = aw;
		}
		return this.awareness;
	}

	private broadcastLocalAwareness() {
		if (this.awareness && this.awareness.getLocalState() !== null) this.sendAwareness([this.ydoc.clientID]);
	}

	private sendAwareness(clients: number[]) {
		if (!this.awareness || !this.subscribed) return;
		const epoch = this.ctx.currentEpoch();
		if (!this.ctx.hasKey(epoch)) return; // no trusted key yet
		const plain = encodeAwarenessUpdate(this.awareness, clients);
		const payload = seal(this.ctx.keyFor(epoch), plain, ad.awareness(this.ctx.spaceId, this.docId, epoch));
		this.ctx.conn.send({ case: "awareness", value: { spaceId: this.ctx.spaceId, docId: this.docId, epoch, payload } });
	}

	releaseAwareness(): void {
		if (!this.awareness) return;
		removeAwarenessStates(this.awareness, [this.ydoc.clientID], "local");
		this.awareness.destroy();
		this.awareness = null;
	}

	// ───────────── persistence ─────────────

	private setSeq(seq: bigint) {
		this.lastSeq = seq;
		this.dirty = true;
		this.seqChanged.emit(seq);
	}

	private scheduleSave() {
		if (this.closed || this.saveTimer) return;
		this.saveTimer = setTimeout(() => {
			this.saveTimer = null;
			void this.save();
		}, 300);
	}

	async save(): Promise<void> {
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
			this.saveTimer = null;
		}
		// Starting over (see discardLocal): the stored record stays as it was until that's done, so
		// a restart meanwhile offers the refused changes again rather than losing them.
		if (this.rebuilding) return;
		if (!this.dirty) return; // the store already holds this state
		this.dirty = false;
		const rec: DocRecord = {
			state: Y.encodeStateAsUpdate(this.ydoc),
			lastSeq: this.lastSeq.toString(),
			maxEpoch: this.maxEpoch,
			// Kept in pieces that each fit in a push (see flushPending).
			pending: packUpdates(this.pending, (p) => p.update).map((g) => g.merged),
		};
		try {
			await this.ctx.store.putDoc(this.key, rec);
		} catch (e) {
			this.dirty = true; // try again next time
			throw e;
		}
		this.ctx.noteSaved(this.docId, this.lastSeq);
	}

	/** Unsubscribe, persist, and free. */
	async close(): Promise<void> {
		if (this.closed) return;
		if (this.versionTimer) {
			clearTimeout(this.versionTimer);
			this.versionTimer = null;
		}
		this.maybeVersion(); // don't lose a due version because the doc is being unloaded
		this.releaseAwareness();
		if (this.subscribed) this.ctx.conn.send({ case: "unsubscribe", value: { spaceId: this.ctx.spaceId, docId: this.docId } });
		this.subscribed = false;
		await this.save();
		this.closed = true;
		this.ydoc.off("update", this.onLocalUpdate);
		this.ydoc.off("update", this.markDirty);
		this.ydoc.destroy();
	}
}
