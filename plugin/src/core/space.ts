// SpaceSync: a space's keys, its index doc, the doc-heads feed and lazily loaded file docs.
import { SpaceKind, SpaceRole, ErrorCode, type SpaceInfo, type DocHead } from "../proto/tezca/v1/sync_pb";
import type { HostConnection } from "./connection";
import { b64u, bytesEqual, unwrapKey, type Identity, open as aeadOpen, seal, ad, fromUtf8, utf8 } from "./crypto";
import {
	commitmentValid,
	keyFingerprint,
	makeCommitment,
	makeOwnerRecord,
	makeWriterRecord,
	ownerRecordValid,
	writerRecordValid,
	type Commitment,
	type EpochCut,
	type TrustState,
	type WriterRecord,
} from "./key-trust";
import type * as Y from "yjs";
import { DocSync, type PushOutcome, type RejectReason } from "./doc-sync";
import type { LocalStore } from "./store";
import { Emitter, log } from "./util";

export const INDEX_DOC = "index";

export interface SpaceContext {
	spaceId: string;
	identity: Identity;
	conn: HostConnection;
	store: LocalStore;
	keyFor(epoch: number): Uint8Array;
	hasKey(epoch: number): boolean;
	/** Is this epoch's key verified (key-trust.ts)? */
	keyTrusted(epoch: number): boolean;
	currentEpoch(): number;
	/** May a doc integrate a write under `epoch` at `seq` (SpaceSync.epochAllowed)? */
	epochAllowed(docId: string, epoch: number, seq: bigint): "ok" | "reject" | "wait";
	/** Has the space moved to an epoch whose key we don't trust yet (hold writes)? */
	epochBehind(): boolean;
	canWrite(): boolean;
	/** Has the host refused this space's writes on this connection (hold them until the next)? */
	writesHeld(): boolean;
	/** Could `pk` write under `epoch` (now, or back when they were a writer)? */
	isWriter(pk: Uint8Array, epoch: number): boolean;
	allocRef(doc: DocSync): number;
	noteSaved(docId: string, seq: bigint): void;
	/** A doc gained (true) or flushed all (false) unacknowledged local updates. */
	notePending(docId: string, pending: boolean): void;
}

export interface SpaceMeta {
	name: string;
	created: number;
}

export function encryptMeta(spaceId: string, key: Uint8Array, epoch: number, meta: SpaceMeta): Uint8Array {
	return seal(key, utf8(JSON.stringify(meta)), ad.meta(spaceId, epoch));
}

interface DocSlot {
	doc: DocSync;
	refs: number;
	idleTimer: ReturnType<typeof setTimeout> | null;
	loading: Promise<DocSync>;
}

const IDLE_UNLOAD_MS = 30_000;

export class SpaceSync implements SpaceContext {
	readonly spaceId: string;
	private keys = new Map<number, Uint8Array>();
	/** The wrapped form each key came in (to notice when the host offers a different one). */
	private wrapped = new Map<number, Uint8Array>();
	private _info: SpaceInfo;
	private slots = new Map<string, DocSlot>();
	private refOwners = new Map<number, DocSync>();
	/** Local last-integrated seq for every doc we have stored (loaded or not). */
	private localSeqs = new Map<string, bigint>();
	/** Latest seq per doc as reported by the server. */
	readonly heads = new Map<string, bigint>();
	/** A doc's server head moved past what we have locally. */
	readonly remoteChanged = new Emitter<string>();
	/** Remote changes were applied to a loaded doc. */
	readonly docApplied = new Emitter<string>();
	/** First full DocHeads list received after (re)connect. */
	readonly headsLoaded = new Emitter<void>();
	/** More of the space's keys became trusted on this device. */
	readonly trustGrew = new Emitter<void>();
	/** Every local update of a loaded doc has been acknowledged by the server (and saved). */
	readonly pushesAcked = new Emitter<DocSync>();
	/** A loaded doc dropped local changes the host refused and now holds the server's state (DocSync.replaced). */
	readonly docReplaced = new Emitter<{ docId: string; doc: DocSync; old: Y.Doc; reason: RejectReason }>();
	/** The host refused a write for a reason that applies to every write here (e.g. quota): hold them until reconnecting. */
	private held = false;
	private headsReady = false;
	private offs: (() => void)[] = [];
	private seqsDirty = false;
	/** Docs with unacknowledged local updates (persisted, so they are flushed after a restart). */
	private pendingDocs = new Set<string>();
	/** `unsentDocs` changed. */
	readonly pendingChanged = new Emitter<void>();
	/** Docs we hold open only to flush their pending updates. */
	private flushHolds = new Set<string>();
	private seqsTimer: ReturnType<typeof setTimeout> | null = null;
	index!: DocSync;

	constructor(
		readonly conn: HostConnection,
		readonly store: LocalStore,
		readonly identity: Identity,
		info: SpaceInfo,
	) {
		this.spaceId = info.spaceId;
		this._info = info;
		this.applyInfo(info);
	}

	/** The latest SpaceInfo (role, epoch, members, wrapped keys). */
	get info(): SpaceInfo {
		return this._info;
	}

	get meta(): SpaceMeta | null {
		if (!this._info.meta.length) return null;
		try {
			return JSON.parse(
				fromUtf8(aeadOpen(this.keyFor(this._info.metaEpoch), this._info.meta, ad.meta(this.spaceId, this._info.metaEpoch))),
			) as SpaceMeta;
		} catch {
			return null;
		}
	}

	get role(): SpaceRole {
		return this._info.role;
	}

	applyInfo(info: SpaceInfo): void {
		const was = this._info.epoch;
		if (info.epoch < was) {
			// A space's epoch only ever goes up: don't follow the host back to an older key.
			log.warn(`host reports epoch ${info.epoch} for space ${this.spaceId}, below ${was}; ignoring that`);
			info = { ...info, epoch: was };
		}
		this._info = info;
		for (const s of this.slots?.values() ?? []) void s.loading.then((d) => this.dropUnwritable(d));
		let keysChanged = false;
		for (const k of info.keys) {
			// A trusted key never changes. An untrusted one is replaced if the host now offers a
			// different one (a bogus key mustn't block the real one for the same epoch).
			if (this.keys.has(k.epoch) && (this.trust?.epochs.has(k.epoch) || bytesEqual(this.wrapped.get(k.epoch) ?? new Uint8Array(), k.wrapped))) continue;
			try {
				this.keys.set(k.epoch, unwrapKey(k.wrapped, this.identity));
				this.wrapped.set(k.epoch, k.wrapped);
				keysChanged = true;
			} catch (e) {
				log.error(`cannot unwrap key epoch ${k.epoch} for space ${this.spaceId}`, e);
			}
		}
		this.evaluateTrust();
		const writersGrew = this.noteWriters();
		this.recordWriters();
		if (keysChanged || writersGrew) this.notifyKeysChanged();
	}

	private notifyKeysChanged(): void {
		this.index?.keysChanged();
		for (const s of this.slots?.values() ?? []) this.whenLoaded(s, (d) => d.keysChanged());
	}

	// ───────────── key trust (key-trust.ts) ─────────────

	private trust: {
		epochs: Set<number>;
		owners: Set<string>;
		ceiling: number;
		/** Newest epoch ever trusted here: never encrypt with an older one. */
		highest: number;
		cuts: EpochCut[];
		/** A newer epoch became trusted; record a cut at the next full DocHeads (see recordCut). */
		pendingCut: number | null;
		/** Everyone seen here as a writer → the newest epoch they were one at (see isWriter). */
		writers: Map<string, number>;
	} | null = null;
	/** Writers vouched for by a trusted owner in the index's `writers` map → epoch. */
	private indexWriters = new Map<string, number>();
	/** Full DocHeads lists asked for and not yet received on this connection. */
	private headsOutstanding = 0;
	private spaceSubscribed = false;
	/**
	 * This device is opening the space for the first time: it trusts no key until its index has
	 * synced with the server, so it can see which keys are committed (see finishBootstrap).
	 */
	private bootstrapping = false;
	private stopped = false;

	/** The user's own vault (or a guest's profile): only the user's own identity commits keys. */
	private get personal(): boolean {
		return this._info.kind === SpaceKind.ROOT || this._info.kind === SpaceKind.PROFILE;
	}

	private get myPk(): string {
		return b64u(this.identity.signPk);
	}

	private ownersInInfo(): string[] {
		return this._info.members.filter((m) => m.role === SpaceRole.OWNER).map((m) => b64u(m.signPk));
	}

	/** Fingerprints of keys this device made (epoch → fp), recorded before it rotated to them. */
	private ownKeys = new Map<number, string>();

	/**
	 * This device is about to rotate the space to `key` at `epoch`: remember that, so the key is
	 * trusted (and committed) even if the rotation is interrupted before its commitment is written.
	 */
	static async rememberOwnKey(store: LocalStore, spaceId: string, epoch: number, key: Uint8Array): Promise<void> {
		const k = `ownkeys/${spaceId}`;
		const prev = (await store.get<Record<string, string>>(k)) ?? {};
		await store.put(k, { ...prev, [epoch]: keyFingerprint(key) });
	}

	/** Key fingerprints (epoch → fp) another of the user's devices vouched for (see addAnchors). */
	private anchors = new Map<number, string>();

	/**
	 * Fingerprints of a space's keys that reached this device out of band, from another of the
	 * user's devices (a pairing link, or the mount table in the user's own vault): matching keys
	 * are trusted, and the space never falls back to trust on first use.
	 */
	static async addAnchors(store: LocalStore, spaceId: string, fps: Record<string, string>): Promise<void> {
		const valid = Object.entries(fps).filter(([e, fp]) => /^\d+$/.test(e) && typeof fp === "string");
		if (!valid.length) return;
		const k = `keyanchors/${spaceId}`;
		const prev = (await store.get<Record<string, string>>(k)) ?? {};
		const next = { ...prev, ...Object.fromEntries(valid) };
		if (valid.every(([e, fp]) => prev[e] === fp)) return;
		await store.put(k, next);
	}

	/** Fingerprints of the keys this device trusts (epoch → fp), to vouch for them elsewhere. */
	trustedFingerprints(): Record<string, string> {
		const out: Record<string, string> = {};
		for (const e of this.trust?.epochs ?? []) {
			const k = this.keys.get(e);
			if (k) out[e] = keyFingerprint(k);
		}
		return out;
	}

	private async loadTrust(): Promise<void> {
		const own = await this.store.get<Record<string, string>>(`ownkeys/${this.spaceId}`);
		this.ownKeys = new Map(Object.entries(own ?? {}).map(([e, fp]) => [Number(e), fp]));
		const anchors = await this.store.get<Record<string, string>>(`keyanchors/${this.spaceId}`);
		this.anchors = new Map(Object.entries(anchors ?? {}).map(([e, fp]) => [Number(e), fp]));
		const saved = await this.store.get<TrustState>(`keytrust/${this.spaceId}`);
		if (saved) {
			this.trust = {
				epochs: new Set(saved.epochs),
				owners: new Set(saved.owners),
				ceiling: saved.ceiling ?? Math.max(-1, ...saved.epochs),
				highest: Math.max(saved.highest ?? -1, ...saved.epochs),
				cuts: saved.cuts ?? [],
				pendingCut: saved.pendingCut ?? null,
				writers: new Map(Object.entries(saved.writers ?? {})),
			};
			this.bootstrapping = !!saved.bootstrapping;
			if (this.noteWriters()) await this.saveTrust();
			return;
		}
		// First time this device opens the space: trust nothing until the index has synced (the
		// keys the host hands over now are no more trustworthy than later ones). From then on,
		// only keys committed by the user (or a known owner).
		this.trust = {
			epochs: new Set(),
			owners: new Set([...this.ownersInInfo(), ...(this.personal ? [this.myPk] : [])]),
			ceiling: -1,
			highest: -1,
			cuts: [],
			pendingCut: null,
			writers: new Map(),
		};
		this.bootstrapping = true;
		this.noteWriters();
	}

	private async saveTrust(): Promise<void> {
		const t = this.trust;
		if (!t) return;
		const rec: TrustState = {
			epochs: [...t.epochs],
			owners: [...t.owners],
			ceiling: t.ceiling,
			highest: t.highest,
			cuts: t.cuts,
			writers: Object.fromEntries(t.writers),
		};
		if (t.pendingCut !== null) rec.pendingCut = t.pendingCut;
		if (this.bootstrapping) rec.bootstrapping = true;
		await this.store.put(`keytrust/${this.spaceId}`, rec);
	}

	/** Remember the current writers (and the epoch they're writers at). True if anything changed. */
	private noteWriters(): boolean {
		const t = this.trust;
		if (!t) return false;
		let grew = false;
		for (const m of this._info.members) {
			if (m.role !== SpaceRole.OWNER && m.role !== SpaceRole.EDITOR) continue;
			const pk = b64u(m.signPk);
			if ((t.writers.get(pk) ?? -1) >= this._info.epoch) continue;
			t.writers.set(pk, this._info.epoch);
			grew = true;
		}
		if (grew && this.index) void this.saveTrust();
		return grew;
	}

	/** Re-read the writers trusted owners vouched for in the index. True if anything changed. */
	private readIndexWriters(): boolean {
		const t = this.trust;
		if (!t || !this.index || this.personal) return false;
		const next = new Map<string, number>();
		this.index.ydoc.getMap<string>("writers").forEach((v, pk) => {
			try {
				const r = JSON.parse(v) as WriterRecord;
				if (t.owners.has(r.by) && writerRecordValid(this.spaceId, pk, r)) next.set(pk, r.epoch);
			} catch {
				/* ignore malformed */
			}
		});
		const same = next.size === this.indexWriters.size && [...next].every(([k, e]) => this.indexWriters.get(k) === e);
		this.indexWriters = next;
		return !same;
	}

	/**
	 * Owners vouch, in the index, for each current writer at the current epoch, so devices that
	 * open the share later still accept their writes after they're removed or demoted.
	 */
	private recordWriters(): void {
		const t = this.trust;
		if (!t || !this.index || this.personal || this._info.role !== SpaceRole.OWNER || !t.owners.has(this.myPk)) return;
		const epoch = this.currentEpoch();
		if (epoch < 0) return;
		const map = this.index.ydoc.getMap<string>("writers");
		const due: string[] = [];
		for (const m of this._info.members) {
			if (m.role !== SpaceRole.OWNER && m.role !== SpaceRole.EDITOR) continue;
			const pk = b64u(m.signPk);
			if ((this.indexWriters.get(pk) ?? -1) < epoch) due.push(pk);
		}
		if (!due.length) return;
		this.index.ydoc.transact(() => {
			for (const pk of due) map.set(pk, JSON.stringify(makeWriterRecord(this.identity, this.spaceId, pk, epoch)));
		}, "tezca-local");
	}

	/** `added` epochs just became trusted. */
	private noteTrusted(added: number[]): void {
		const t = this.trust;
		if (!t || !added.length) return;
		const top = Math.max(...added);
		t.highest = Math.max(t.highest, top);
		this.trustGrew.emit();
		// Older keys stay valid for what was written before this one arrived, not after: remember
		// how far each doc had got (see epochAllowed).
		if (top > Math.min(...t.epochs) && (t.pendingCut === null || top > t.pendingCut)) {
			t.pendingCut = top;
			this.requestHeads();
		}
	}

	/** Ask for a fresh full DocHeads list (answered after everything the server sent before). */
	private requestHeads(): void {
		if (!this.spaceSubscribed || this.conn.status !== "online") return; // the next subscribe will bring one
		this.headsOutstanding++;
		this.conn.send({ case: "subscribeSpace", value: { spaceId: this.spaceId } });
	}

	/** Record each doc's server head as the point after which older epochs are refused. */
	private recordCut(): void {
		const t = this.trust;
		if (!t || t.pendingCut === null) return;
		const heads: Record<string, string> = {};
		for (const [d, s] of this.heads) heads[d] = s.toString();
		t.cuts.push({ epoch: t.pendingCut, heads });
		t.pendingCut = null;
		void this.saveTrust();
		this.notifyKeysChanged(); // docs that stopped to wait for this can carry on
	}

	/**
	 * May a doc integrate a write (update or snapshot) at `epoch` with sequence number `seq`?
	 * Writes under an older epoch than one trusted later are history: they're accepted only up to
	 * where the doc stood on the server when that newer epoch became trusted here ("wait" while
	 * that isn't known yet).
	 */
	epochAllowed(docId: string, epoch: number, seq: bigint): "ok" | "reject" | "wait" {
		const t = this.trust;
		if (!t) return "ok";
		if (t.pendingCut !== null && epoch < t.pendingCut) return "wait";
		for (const c of t.cuts) if (epoch < c.epoch && seq > BigInt(c.heads[docId] ?? "0")) return "reject";
		return "ok";
	}

	/**
	 * The index has synced with the server for the first time on this device: decide which keys
	 * to trust. A space with any key commitment needs one for every key, and so does one another
	 * of the user's devices vouched for (anchors: the index could have been withheld). Only spaces
	 * from before commitments, with no anchor, fall back to trusting the keys this device holds now.
	 */
	private finishBootstrap(): void {
		const t = this.trust;
		if (!t || !this.bootstrapping || this.stopped) return;
		const commits = this.index.ydoc.getMap<string>("keys");
		t.ceiling = commits.size || this.anchors.size ? -1 : Math.max(-1, ...this.keys.keys());
		this.bootstrapping = false;
		this.evaluateTrust();
		void this.saveTrust();
	}

	/** Re-check which keys to trust (after new keys, or new commitments in the index). */
	private evaluateTrust(): void {
		const t = this.trust;
		if (!t || !this.index) return;
		const commits = this.index.ydoc.getMap<string>("keys");
		const ownerRecs = this.index.ydoc.getMap<string>("owners");
		let changed = false;
		const added: number[] = [];
		// Owners promoted by an owner we already trust.
		for (let grew = true; grew; ) {
			grew = false;
			ownerRecs.forEach((v, pk) => {
				if (t.owners.has(pk)) return;
				try {
					const r = JSON.parse(v) as { by: string; sig: string };
					if (t.owners.has(r.by) && ownerRecordValid(this.spaceId, pk, r)) {
						t.owners.add(pk);
						grew = changed = true;
					}
				} catch {
					/* ignore malformed */
				}
			});
		}
		for (const [epoch, key] of this.keys) {
			if (t.epochs.has(epoch)) continue;
			// A key this device made itself (a rotation whose commitment may not have been written),
			// or one another of the user's devices vouched for out of band (see addAnchors).
			const fp = keyFingerprint(key);
			const mine = this.ownKeys.get(epoch) === fp || this.anchors.get(epoch) === fp;
			if (this.bootstrapping && !mine) continue;
			let c: Commitment | null = null;
			try {
				c = JSON.parse(commits.get(String(epoch)) ?? "null") as Commitment | null;
			} catch {
				c = null;
			}
			let ok = false;
			if (mine) ok = true;
			else if (c) {
				const signer = this.personal ? c.by === this.myPk : t.owners.has(c.by);
				ok = signer && commitmentValid(c, this.spaceId, epoch, key);
				if (!ok) log.warn(`not trusting key epoch ${epoch} of space ${this.spaceId}: its commitment doesn't check out`);
			} else ok = !this.anchors.size && epoch <= t.ceiling; // from before commitments (trust on first use)
			if (ok) {
				t.epochs.add(epoch);
				added.push(epoch);
				changed = true;
			}
		}
		// (After the owners: who vouched for a writer matters.)
		if (this.readIndexWriters()) this.notifyKeysChanged(); // a refused write may be acceptable now
		if (!changed) return;
		this.noteTrusted(added);
		void this.saveTrust();
		this.commitTrustedKeys();
		// A newly trusted key (first one, or after a rotation): send what was waiting for it.
		this.retryPushes();
	}

	private retryPushes(): void {
		if (!this.slots) return;
		this.index?.retryPush();
		for (const s of this.slots.values()) this.whenLoaded(s, (d) => d.retryPush());
	}

	/** Write commitments for trusted keys that don't have one yet (if we may commit keys here). */
	private commitTrustedKeys(): void {
		this.recordWriters(); // (a new key: writers carry over to it)
		const t = this.trust;
		if (!t || !this.index || !this.canWrite()) return;
		if (!this.personal && !t.owners.has(this.myPk)) return;
		if (this.personal && this._info.role !== SpaceRole.OWNER) return;
		const commits = this.index.ydoc.getMap<string>("keys");
		const missing = [...t.epochs].filter((e) => !commits.has(String(e)) && this.keys.has(e));
		if (!missing.length) return;
		this.index.ydoc.transact(() => {
			for (const e of missing) commits.set(String(e), JSON.stringify(makeCommitment(this.identity, this.spaceId, e, this.keys.get(e)!)));
		}, "tezca-local");
	}

	/** This device made `key` for `epoch` (a rotation): trust and commit it. */
	async trustOwnKey(epoch: number, key: Uint8Array): Promise<void> {
		this.keys.set(epoch, key);
		if (this.trust && !this.trust.epochs.has(epoch)) {
			this.trust.epochs.add(epoch);
			this.noteTrusted([epoch]);
			await this.saveTrust();
		}
		this.commitTrustedKeys();
		this.evaluateTrust();
		this.retryPushes();
	}

	/** Record that `owner` (b64u sign pk) was made an owner by us, so other devices trust their keys. */
	recordOwner(owner: string): void {
		if (!this.index) return;
		this.index.ydoc.transact(() => this.index.ydoc.getMap<string>("owners").set(owner, JSON.stringify(makeOwnerRecord(this.identity, this.spaceId, owner))), "tezca-local");
		this.trust?.owners.add(owner);
		void this.saveTrust();
	}

	// ───────────── SpaceContext ─────────────

	hasKey(epoch: number): boolean {
		return this.keys.has(epoch);
	}
	keyTrusted(epoch: number): boolean {
		return !!this.trust?.epochs.has(epoch);
	}
	/** Can we encrypt with this epoch's key (we have it and trust it)? */
	canEncrypt(epoch: number): boolean {
		return this.keys.has(epoch) && !!this.trust?.epochs.has(epoch);
	}
	keyFor(epoch: number): Uint8Array {
		const k = this.keys.get(epoch);
		if (!k) throw new Error(`no key for epoch ${epoch} in space ${this.spaceId}`);
		return k;
	}
	/**
	 * The epoch to encrypt with: the newest key we ever trusted, never an older one (-1 if none
	 * yet, or if the host no longer hands it over).
	 */
	currentEpoch(): number {
		const top = this.trust?.highest ?? -1;
		return this.canEncrypt(top) ? top : -1;
	}
	/**
	 * The space has moved on to an epoch whose key this device doesn't trust yet: the host would
	 * refuse writes under ours, so hold them until that key is trusted (evaluateTrust retries).
	 */
	epochBehind(): boolean {
		return this._info.epoch > this.currentEpoch();
	}
	canWrite(): boolean {
		return this._info.role === SpaceRole.OWNER || this._info.role === SpaceRole.EDITOR;
	}
	writesHeld(): boolean {
		return this.held;
	}

	/**
	 * Made a viewer with local changes still unsent: the host will never take them. Those docs
	 * start over from the server's state; the mirror keeps the changes as conflict copies.
	 */
	private dropUnwritable(doc: DocSync): void {
		if (this._info.role === SpaceRole.VIEWER && doc.hasPending) doc.discardLocal("forbidden");
	}

	/** What a doc does with a push the host refused (see DocSync.handlePushError). */
	private pushOutcome(code: ErrorCode, message: string): PushOutcome {
		switch (code) {
			case ErrorCode.INTERNAL:
			case ErrorCode.EPOCH_STALE:
				return "retry";
			case ErrorCode.FORBIDDEN:
				// Made a viewer (or removed): the refreshed role decides (dropUnwritable, or the share
				// is unmounted and its files stay as they are).
				void this.refreshInfo();
				return "hold";
			case ErrorCode.TOO_LARGE:
				if (!/quota/i.test(message)) return "too-large";
				this.held = true; // every other write would be refused too
				return "quota";
			default:
				this.held = true;
				return "refused";
		}
	}
	/**
	 * Could `pk` write under `epoch`? Current writers, and former ones (removed or demoted since)
	 * for epochs they were writers at, so what they wrote back then still loads.
	 */
	isWriter(pk: Uint8Array, epoch: number): boolean {
		if (!this._info.members.length) return bytesEqual(pk, this.identity.signPk);
		if (this._info.members.some((m) => bytesEqual(m.signPk, pk) && (m.role === SpaceRole.OWNER || m.role === SpaceRole.EDITOR))) return true;
		const k = b64u(pk);
		const until = Math.max(this.trust?.writers.get(k) ?? -1, this.indexWriters.get(k) ?? -1);
		return epoch <= until;
	}
	allocRef(doc: DocSync): number {
		// One counter per connection (shared with request ids), so errors, which carry only the
		// number, can't be claimed by another space or request on the same connection.
		const ref = this.conn.allocRid();
		this.refOwners.set(ref, doc);
		return ref;
	}
	noteSaved(docId: string, seq: bigint): void {
		if (this.localSeqs.get(docId) === seq) return;
		this.localSeqs.set(docId, seq);
		this.seqsDirty = true;
		if (!this.seqsTimer)
			this.seqsTimer = setTimeout(() => {
				this.seqsTimer = null;
				void this.saveSeqs();
			}, 1000);
	}

	notePending(docId: string, pending: boolean): void {
		const had = this.pendingDocs.has(docId);
		if (pending === had) return;
		if (pending) this.pendingDocs.add(docId);
		else {
			this.pendingDocs.delete(docId);
			const slot = this.slots.get(docId);
			if (slot) this.pushesAcked.emit(slot.doc);
			if (this.flushHolds.delete(docId)) this.release(docId);
		}
		this.seqsDirty = true;
		this.scheduleSeqsSave();
		this.pendingChanged.emit();
	}

	/** How many docs (notes, and the file list) have local changes the server hasn't acknowledged. */
	get unsentDocs(): number {
		return this.pendingDocs.size;
	}

	private scheduleSeqsSave() {
		if (!this.seqsTimer)
			this.seqsTimer = setTimeout(() => {
				this.seqsTimer = null;
				void this.saveSeqs();
			}, 1000);
	}

	// ───────────── lifecycle ─────────────

	async start(): Promise<void> {
		const seqs = await this.store.get<Record<string, string>>(`seqs/${this.spaceId}`);
		if (seqs) for (const [d, s] of Object.entries(seqs)) this.localSeqs.set(d, BigInt(s));
		const pending = await this.store.get<string[]>(`pending/${this.spaceId}`);
		await this.loadTrust();
		this.index = await this.acquire(INDEX_DOC);
		const onCommit = () => this.evaluateTrust();
		const watched = ["keys", "owners", "writers"].map((m) => this.index.ydoc.getMap(m));
		for (const m of watched) m.observe(onCommit);
		this.offs.push(() => {
			for (const m of watched) m.unobserve(onCommit);
		});
		if (this.bootstrapping) void this.index.whenSynced().then(() => this.finishBootstrap());
		this.evaluateTrust();
		this.commitTrustedKeys();
		for (const d of pending ?? []) {
			if (d === INDEX_DOC) continue;
			this.pendingDocs.add(d);
			this.flushHolds.add(d);
			void this.acquire(d);
		}
		const c = this.conn;
		const mine = (v: { spaceId: string }) => v.spaceId === this.spaceId;
		this.offs.push(
			c.online.on(() => this.onOnline()),
			c.statusChanged.on((s) => {
				if (s !== "online") this.onOffline();
			}),
			c.on("docHeads", (v) => mine(v) && this.onHeads(v.full, v.heads)),
			c.on("snapshot", (v) => mine(v) && this.slots.get(v.docId)?.doc.handleSnapshot(v)),
			c.on("updates", (v) => mine(v) && this.slots.get(v.docId)?.doc.handleUpdates(v)),
			c.on("syncDone", (v) => mine(v) && this.slots.get(v.docId)?.doc.handleSyncDone(v)),
			c.on("ack", (v) => {
				const d = this.refOwners.get(v.ref);
				if (!mine(v) || !d) return;
				this.refOwners.delete(v.ref);
				d.handleAck(v);
			}),
			c.on("snapshotAck", (v) => {
				const d = this.refOwners.get(v.ref);
				if (!mine(v) || !d) return;
				this.refOwners.delete(v.ref);
				d.handleSnapshotAck(v);
			}),
			c.on("awareness", (v) => mine(v) && this.slots.get(v.docId)?.doc.handleAwareness(v)),
			c.on("error", (e) => {
				const d = e.rid ? this.refOwners.get(e.rid) : undefined;
				if (!d) return;
				this.refOwners.delete(e.rid);
				log.warn(`push rejected on ${d.key}: ${ErrorCode[e.code]} ${e.message}`);
				d.handlePushError(e.rid, this.pushOutcome(e.code, e.message));
				if (e.code === ErrorCode.EPOCH_STALE) void this.refreshInfo();
			}),
		);
		if (c.status === "online") this.onOnline();
	}

	async stop(): Promise<void> {
		this.stopped = true;
		for (const off of this.offs) off();
		this.offs = [];
		// One note failing to close mustn't keep the rest (and the seq table) from being saved.
		const closed = await Promise.allSettled([...this.slots.values()].map(async (s) => (await s.loading).close()));
		for (const r of closed) if (r.status === "rejected") log.warn(`couldn't close a note of ${this.spaceId}`, r.reason);
		this.slots.clear();
		await this.saveSeqs();
	}

	private onOnline() {
		this.held = false; // try again: the host may have more room now
		this.headsReady = false;
		this.spaceSubscribed = true;
		this.headsOutstanding = 1;
		this.conn.send({ case: "subscribeSpace", value: { spaceId: this.spaceId } });
		for (const s of this.slots.values()) this.whenLoaded(s, (d) => d.connect());
	}

	private onOffline() {
		this.headsReady = false;
		this.spaceSubscribed = false;
		this.headsOutstanding = 0;
		this.refOwners.clear();
		for (const s of this.slots.values()) this.whenLoaded(s, (d) => d.disconnected());
	}

	async refreshInfo(): Promise<void> {
		try {
			const list = await this.conn.request((rid) => ({ case: "listSpaces", value: { rid } }), "spaceList");
			const info = list.spaces.find((s) => s.spaceId === this.spaceId);
			if (info) this.applyInfo(info);
		} catch (e) {
			log.warn("refreshInfo failed", e);
		}
	}

	private onHeads(full: boolean, heads: DocHead[]) {
		for (const h of heads) {
			const latest = h.latestSeq > h.snapshotSeq ? h.latestSeq : h.snapshotSeq;
			this.heads.set(h.docId, latest);
			if (latest > this.localSeq(h.docId)) this.remoteChanged.emit(h.docId);
		}
		if (full) {
			this.headsOutstanding = Math.max(0, this.headsOutstanding - 1);
			if (this.headsOutstanding === 0) this.recordCut();
		}
		if (full && !this.headsReady) {
			this.headsReady = true;
			this.headsLoaded.emit();
		}
	}

	get isHeadsReady(): boolean {
		return this.headsReady;
	}

	localSeq(docId: string): bigint {
		const stored = this.localSeqs.get(docId) ?? 0n;
		const slot = this.slots.get(docId);
		if (slot && slot.doc.lastSeq > stored) return slot.doc.lastSeq;
		return stored;
	}

	/** Docs whose server head is ahead of our local copy. */
	staleDocs(): string[] {
		const out: string[] = [];
		for (const [d, s] of this.heads) if (s > this.localSeq(d)) out.push(d);
		return out;
	}

	// ───────────── doc management ─────────────

	isLoaded(docId: string): boolean {
		return this.slots.has(docId);
	}

	/** Run `fn` on a slot's doc once it's loaded. A failed load is its acquirer's to report: skip it. */
	private whenLoaded(s: DocSlot, fn: (d: DocSync) => void): void {
		void s.loading.then(fn, () => {});
	}

	/** Load (from local store) and subscribe a doc. Callers must `release()` when done. */
	acquire(docId: string): Promise<DocSync> {
		const slot = this.slots.get(docId);
		if (slot) {
			slot.refs++;
			if (slot.idleTimer) {
				clearTimeout(slot.idleTimer);
				slot.idleTimer = null;
			}
			return slot.loading;
		}
		const doc = new DocSync(this, docId);
		doc.remoteApplied.on(() => this.docApplied.emit(docId));
		doc.replaced.on((r) => this.docReplaced.emit({ docId, doc, ...r }));
		doc.synced.on(() => this.dropUnwritable(doc));
		const loading = doc.load().then(
			() => {
				if (this.conn.status === "online") doc.connect();
				return doc;
			},
			(e) => {
				// Don't keep the failure: the next acquire tries loading it again.
				if (this.slots.get(docId) === created) this.slots.delete(docId);
				throw e;
			},
		);
		const created: DocSlot = { doc, refs: 1, idleTimer: null, loading };
		this.slots.set(docId, created);
		return loading;
	}

	release(docId: string): void {
		const slot = this.slots.get(docId);
		if (!slot || docId === INDEX_DOC) return;
		slot.refs = Math.max(0, slot.refs - 1);
		if (slot.refs > 0 || slot.idleTimer) return;
		slot.idleTimer = setTimeout(() => {
			slot.idleTimer = null;
			if (slot.refs > 0 || slot.doc.hasPending) {
				if (slot.refs === 0) this.release(docId); // retry later
				return;
			}
			this.slots.delete(docId);
			void slot.doc.close();
		}, IDLE_UNLOAD_MS);
	}

	/** Acquire a doc and wait for it to be in sync with the server (if online). */
	async acquireSynced(docId: string, timeoutMs = 20_000): Promise<DocSync> {
		const doc = await this.acquire(docId);
		if (this.conn.status !== "online") return doc;
		if (doc.phase === "live" && doc.isSynced) return doc;
		let off = () => {};
		let timer: ReturnType<typeof setTimeout> | undefined;
		await new Promise<void>((r) => {
			off = doc.synced.on(() => r());
			timer = setTimeout(r, timeoutMs);
		});
		off();
		clearTimeout(timer);
		return doc;
	}

	async deleteLocalDoc(docId: string): Promise<void> {
		const slot = this.slots.get(docId);
		if (slot) return; // in use
		await this.store.deleteDoc(`${this.spaceId}/${docId}`);
		this.localSeqs.delete(docId);
		this.seqsDirty = true;
	}

	/** Flush every loaded doc and the seq table. */
	async flush(): Promise<void> {
		await Promise.all([...this.slots.values()].map(async (s) => (await s.loading).save()));
		await this.saveSeqs();
	}

	private async saveSeqs() {
		if (!this.seqsDirty) return;
		this.seqsDirty = false;
		const obj: Record<string, string> = {};
		for (const [d, s] of this.localSeqs) obj[d] = s.toString();
		await this.store.put(`seqs/${this.spaceId}`, obj);
		await this.store.put(`pending/${this.spaceId}`, [...this.pendingDocs]);
	}
}
