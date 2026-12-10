// SyncEngine: the user's root (or profile) space, and every share mounted in the vault, across
// one connection per host.
import { fromBinary, toBinary } from "@bufbuild/protobuf";
import { SpaceInfoSchema, SpaceKind, SpaceRole, type SpaceInfo } from "../proto/tezca/v1/sync_pb";
import { BlobClient } from "./blobs";
import { HostConnection, type ConnStatus, type WSCtor } from "./connection";
import { fromB64u, newSpaceKey, randomBytes, unwrapInvite, wrapForInvite, wrapKey, b64u, type Identity } from "./crypto";
import { anyConfig, configFileIncluded, configFolderIncluded, type ConfigCategories } from "./config-sync";
import { DEFAULT_MAX_BLOB_BYTES, DiskMirror, LOCAL_ORIGIN, type DeleteGuards, type MirrorNotice } from "./mirror";
import { safeAvatar, safeColor, safeName } from "./presence";
import { Mounts, mountPathProblem, safeFolderName, within, type Mount } from "./mounts";
import { HostApi, ShareApi, createSpace, fetchHttp, listSpaces, normalizeHost, waitOnline, type HttpFn, type ShareRole } from "./setup";
import { keyFingerprint, type TrustState } from "./key-trust";
import type { DocSync } from "./doc-sync";
import { SpaceSync } from "./space";
import type { LocalStore } from "./store";
import { Emitter, log } from "./util";
import type { VaultAdapter } from "./vault";

/** How long a device waits for another of the user's devices to add a just-shared folder's files. */
const SEEDING_WAIT_MS = 10 * 60_000;

export interface EngineOptions {
	/** The host of the user's root (or profile) space. */
	host: string;
	identity: Identity;
	deviceId: string;
	deviceName: string;
	/** The user's root space (private vault), or a hostless guest's profile space. */
	spaceId: string;
	store: LocalStore;
	vault: VaultAdapter;
	clientVersion: string;
	WebSocketImpl?: WSCtor;
	isBound?: (vaultPath: string) => boolean;
	/** How long to wait for the server before reconciling from local state. */
	startupWaitMs?: number;
	/** HTTP transport for blobs and share management (Obsidian passes requestUrl; defaults to fetch). */
	http?: HttpFn;
	/** Retry delay for failed blob transfers. */
	blobRetryMs?: number;
	/** Display name and cursor colour other members of a share see. */
	profile?: () => { name: string; color: string };
	/** Config-folder sync (private space only): which categories, the folder, and our own plugin id. */
	config?: { dir: string; categories: ConfigCategories; ownPluginId: string };
	/** When deletes are held back until confirmed (tests and the simulator tune these). */
	deleteGuards?: Partial<DeleteGuards>;
}

export interface EngineStatus {
	conn: ConnStatus;
	ready: boolean;
	busy: boolean;
	/** Docs with local changes the server hasn't acknowledged yet. */
	unsent: number;
	/** The safety brake held back changes, until the user applies them or restores the files. */
	paused: boolean;
	/** Deletes from another device held back, until the user applies them or keeps their copies. */
	heldDeletes: number;
}

/** A space being synced into the vault. */
export interface MountedSpace {
	spaceId: string;
	host: string;
	/** Vault folder ("" for the root space). */
	mount: string;
	space: SpaceSync;
	mirror: DiskMirror;
}

/** A community plugin recommended by a shared folder (its id in Obsidian's plugin directory). */
export interface RecommendedPlugin {
	id: string;
	name: string;
	author?: string;
}

export interface ShareMember {
	signPk: Uint8Array;
	role: SpaceRole;
	name?: string;
	color?: string;
	avatar?: string;
	isMe: boolean;
}

export const ROLE_NAMES: Record<number, ShareRole> = { [SpaceRole.OWNER]: "owner", [SpaceRole.EDITOR]: "editor", [SpaceRole.VIEWER]: "viewer" };

/** Everything this device holds for one host. */
/** The user's own profile, shared by all their devices. */
export interface MyProfile {
	name?: string;
	color?: string;
	avatar?: string;
}

export class HostLink {
	readonly conn: HostConnection;
	readonly api: HostApi;
	readonly shareApi: ShareApi;
	readonly blobs: BlobClient;
	infos = new Map<string, SpaceInfo>();
	maxBlobBytes = DEFAULT_MAX_BLOB_BYTES;
	offs: (() => void)[] = [];

	constructor(
		readonly host: string,
		opts: EngineOptions,
		http: HttpFn,
	) {
		this.conn = new HostConnection({
			host,
			identity: opts.identity,
			deviceId: opts.deviceId,
			clientVersion: opts.clientVersion,
			WebSocketImpl: opts.WebSocketImpl,
			// Pin the server identity this device first saw for this host.
			checkServerId: async (id) => {
				const key = `serverid/${host}`;
				const pinned = await opts.store.get<string>(key);
				if (!pinned) {
					await opts.store.put(key, id);
					return true;
				}
				return pinned === id;
			},
		});
		this.api = new HostApi(host, http);
		this.shareApi = new ShareApi(this.api, opts.identity);
		this.blobs = new BlobClient(host, opts.identity, http);
	}
}

export class SyncEngine {
	readonly status = new Emitter<EngineStatus>();
	readonly notices = new Emitter<MirrorNotice>();
	/** Fires when shares are mounted, unmounted or change role/membership. */
	readonly sharesChanged = new Emitter<void>();
	/** Our profile (picture) changed, here or on another of our devices. */
	readonly profileChanged = new Emitter<void>();
	/** A note's CRDT was replaced by the server's state (DiskMirror.docReplaced): rebind its editors. */
	readonly docReplaced = new Emitter<DocSync>();
	/** The files kept on this device only changed (see `keptAfterDelete`). */
	readonly localOnlyChanged = new Emitter<void>();
	/** The root space; its mirror is null for a hostless guest's profile space (no private files). */
	root: (Omit<MountedSpace, "mirror"> & { mirror: DiskMirror | null }) | null = null;
	readonly shares = new Map<string, MountedSpace>();
	mounts: Mounts | null = null;
	readonly hosts = new Map<string, HostLink>();
	readonly primary: HostLink;
	private readonly http: HttpFn;
	private stopped = false;
	private offs: (() => void)[] = [];
	/** Serialises mount/unmount work. */
	private mountQueue: Promise<unknown> = Promise.resolve();
	private starting = new Set<string>();
	/** Folders just moved in the vault (see onVaultEvent). */
	private folderMoves: { from: string; to: string }[] = [];
	/** Mirrors whose last reconcile the safety brake held back. */
	private readonly paused = new Set<DiskMirror>();

	constructor(readonly opts: EngineOptions) {
		this.http = opts.http ?? fetchHttp;
		this.primary = this.link(opts.host);
	}

	/** The primary host's connection (compatibility). */
	get conn(): HostConnection {
		return this.primary.conn;
	}
	get api(): HostApi {
		return this.primary.api;
	}
	get shareApi(): ShareApi {
		return this.primary.shareApi;
	}
	/** The root space (compatibility accessors). */
	get space(): SpaceSync | null {
		return this.root?.space ?? null;
	}
	get mirror(): DiskMirror | null {
		return this.root?.mirror ?? null;
	}
	/** Is the root space a hostless guest's profile (no private files synced)? */
	get isProfile(): boolean {
		return this.root?.space.info.kind === SpaceKind.PROFILE;
	}

	/** The mounted space (root or share) a vault path belongs to. */
	spaceFor(vaultPath: string): MountedSpace | null {
		for (const s of this.shares.values()) if (within(vaultPath, s.mount)) return s;
		return this.root?.mirror ? (this.root as MountedSpace) : null;
	}

	/** The host link for a host URL, creating (and connecting) it if needed. */
	link(host: string): HostLink {
		const key = normalizeHost(host);
		let l = this.hosts.get(key);
		if (l) return l;
		l = new HostLink(key, this.opts, this.http);
		this.hosts.set(key, l);
		l.conn.statusChanged.on(() => this.emitStatus());
		if (this.root) this.startLink(l); // links made after start connect right away
		return l;
	}

	private startLink(l: HostLink) {
		if (l.offs.length) return;
		l.offs.push(
			l.conn.online.on(() => void this.onOnline(l)),
			l.conn.on("spaceChanged", () => void this.refreshInfos(l).catch((e) => log.warn("refresh after a space change failed", e))),
		);
		l.conn.start();
		void this.fetchLimits(l);
	}

	// ───────────── lifecycle ─────────────

	async start(): Promise<void> {
		const { store, spaceId } = this.opts;
		const p = this.primary;
		// Mount moves/deletes must be seen before any mirror reacts to the same event.
		this.offs.push(this.opts.vault.onEvent((e) => this.onVaultEvent(e)));
		p.conn.start();
		let info = await this.cachedInfo(spaceId);
		if (!info) {
			try {
				await waitOnline(p.conn, 60_000);
			} catch (e) {
				if (this.stopped) return;
				throw e;
			}
			await this.refreshInfos(p);
			info = p.infos.get(spaceId) ?? null;
			if (!info) throw new Error(`Space ${spaceId} not found on the server (or access was removed)`);
		}
		if (this.stopped) return;

		const space = new SpaceSync(p.conn, store, this.opts.identity, info);
		await space.start();
		this.mounts = new Mounts(space.index.ydoc);
		const profile = info.kind === SpaceKind.PROFILE;
		const mirror = profile ? null : this.newMirror(p, space, "", () => this.mounts!.all().map((m) => m.path), this.configScope());
		this.root = { spaceId, host: p.host, mount: "", space, mirror };
		// Now that root exists, wire every link (the primary and any made so far).
		for (const l of this.hosts.values()) {
			if (l === p) {
				l.offs.push(
					l.conn.online.on(() => void this.onOnline(l)),
					l.conn.on("spaceChanged", () => void this.refreshInfos(l).catch((e) => log.warn("refresh after a space change failed", e))),
				);
				void this.fetchLimits(l);
			} else this.startLink(l);
		}
		await mirror?.start();

		// Prefer reconciling against an up-to-date index; fall back to local state when offline.
		await this.waitForServerState(p, space, this.opts.startupWaitMs ?? 8000);
		if (this.stopped) return;
		await mirror?.initialReconcile();
		this.offs.push(this.mounts.onChange(() => this.syncMounts()));
		// Our profile picture lives in our own space; when it changes (set on another device too),
		// republish it to the shared folders.
		const myProfile = space.index.ydoc.getMap<string>("members");
		const onProfile = (ev: { keysChanged: Set<string> }) => {
			if (!ev.keysChanged.has(this.myKey)) return;
			this.updateProfile();
			this.profileChanged.emit();
		};
		myProfile.observe(onProfile);
		this.offs.push(() => myProfile.unobserve(onProfile));
		this.syncMounts();
		log.info(`space ${spaceId} ready`);
		this.emitStatus();
	}

	private configScope() {
		const c = this.opts.config;
		if (!c || !anyConfig(c.categories)) return undefined;
		return {
			dir: c.dir,
			file: (rel: string) => configFileIncluded(rel, c.categories, c.ownPluginId),
			folder: (rel: string) => configFolderIncluded(rel, c.categories, c.ownPluginId),
		};
	}

	private newMirror(l: HostLink, space: SpaceSync, mount: string, excluded?: () => string[], config?: DiskMirror["opts"]["config"]): DiskMirror {
		const mirror = new DiskMirror(space, this.opts.vault, {
			config,
			mount,
			deviceName: this.opts.deviceName,
			isBound: this.opts.isBound,
			blobs: l.blobs,
			maxBlobBytes: () => l.maxBlobBytes,
			retryMs: this.opts.blobRetryMs,
			excluded,
			guards: this.opts.deleteGuards,
		});
		mirror.notices.on((n) => {
			if (n.kind === "brake") {
				this.paused.add(mirror);
				this.emitStatus();
			}
			this.notices.emit(n);
		});
		mirror.docReplaced.on((d) => this.docReplaced.emit(d));
		mirror.localOnlyChanged.on(() => this.localOnlyChanged.emit());
		mirror.heldChanged.on(() => this.emitStatus());
		mirror.idleChanged.on(() => this.emitStatus());
		space.pendingChanged.on(() => this.emitStatus());
		return mirror;
	}

	private async waitForServerState(l: HostLink, space: SpaceSync, ms: number) {
		const deadline = Date.now() + ms;
		const until = (p: Promise<void>) =>
			Promise.race([p, new Promise<void>((r) => setTimeout(r, Math.max(0, deadline - Date.now())))]);
		try {
			await until(waitOnline(l.conn, ms));
		} catch {
			return;
		}
		if (l.conn.status !== "online") return;
		await until(space.index.whenSynced());
		if (!space.isHeadsReady) {
			let off = () => {};
			await until(new Promise<void>((r) => (off = space.headsLoaded.on(() => r()))));
			off(); // (also when the deadline won)
		}
	}

	private async cachedInfo(spaceId: string): Promise<SpaceInfo | null> {
		const cached = await this.opts.store.get<Uint8Array>(`spaceinfo/${spaceId}`);
		return cached ? fromBinary(SpaceInfoSchema, cached) : null;
	}

	private hostOf(m: Mount): string {
		return m.host ? normalizeHost(m.host) : this.primary.host;
	}

	/** Re-read the spaces this user has on a host (all hosts by default), apply keys/roles, and drop shares we lost. */
	async refreshInfos(l?: HostLink): Promise<void> {
		if (!l) {
			await Promise.all([...this.hosts.values()].map((h) => this.refreshInfos(h).catch((e) => log.warn(`refresh ${h.host} failed`, e))));
			return;
		}
		const spaces = await listSpaces(l.conn);
		l.infos = new Map(spaces.map((s) => [s.spaceId, s]));
		for (const s of spaces) await this.opts.store.put(`spaceinfo/${s.spaceId}`, toBinary(SpaceInfoSchema, s));
		if (l === this.primary && this.root) this.root.space.applyInfo(l.infos.get(this.opts.spaceId) ?? this.root.space.info);
		for (const sh of this.shares.values()) {
			if (sh.host !== l.host) continue;
			const i = l.infos.get(sh.spaceId);
			if (i) sh.space.applyInfo(i);
			this.writeProfile(sh.space); // e.g. just made an editor: viewers can't publish their name
		}
		// Mounted shares on this host we're no longer a member of: unmount (files stay as private files).
		for (const m of this.mounts?.all() ?? []) {
			if (this.hostOf(m) !== l.host || l.infos.has(m.spaceId)) continue;
			this.notices.emit({ kind: "preserved", message: `You no longer have access to the shared folder "${m.path}". Its files stay in your vault${this.isProfile ? "" : " as private files"}.`, paths: [m.path] });
			this.mounts!.remove(m.spaceId, LOCAL_ORIGIN);
		}
		this.sharesChanged.emit();
	}

	private async fetchLimits(l: HostLink) {
		try {
			const info = await l.api.info();
			if (info.max_blob_bytes) l.maxBlobBytes = info.max_blob_bytes;
			l.conn.features = new Set(info.features ?? []);
		} catch (e) {
			log.debug(`could not read ${l.host} limits`, e);
		}
	}

	private async onOnline(l: HostLink) {
		for (const s of this.allSpaces()) if (s.host === l.host) s.mirror.retryTransfers();
		try {
			await this.refreshInfos(l);
		} catch (e) {
			log.warn("could not refresh space info", e);
		}
		this.syncMounts();
	}

	// ───────────── mounts ─────────────

	private allSpaces(): MountedSpace[] {
		return [...(this.root?.mirror ? [this.root as MountedSpace] : []), ...this.shares.values()];
	}

	/** Bring running share mirrors in line with the mount table. */
	private syncMounts(): void {
		this.mountQueue = this.mountQueue.then(() => this.syncMountsNow()).catch((e) => log.error("mount sync failed", e));
	}

	private async syncMountsNow(): Promise<void> {
		if (this.stopped || !this.mounts) return;
		const want = new Map(this.mounts.all().map((m) => [m.spaceId, m]));
		for (const [id, sh] of [...this.shares]) {
			const m = want.get(id);
			if (m && m.path === sh.mount) continue;
			await this.unmountNow(id, m === undefined);
			// Moved on another device: move the folder here too before remounting, or the share
			// would see its files missing at the new path (and the old folder would turn private).
			if (m) await this.followMount(sh.mount, m.path);
		}
		for (const m of want.values()) if (!this.shares.has(m.spaceId)) void this.mountShare(m);
	}

	/** A mount moved on another device: move its folder here too (unless it's already there). */
	private async followMount(from: string, to: string): Promise<void> {
		if (!(await this.opts.vault.exists(from)) || (await this.opts.vault.exists(to))) return;
		try {
			await this.opts.vault.rename(from, to);
		} catch (e) {
			log.warn(`could not move ${from} to ${to}`, e);
		}
	}

	private async unmountNow(spaceId: string, rescan: boolean): Promise<void> {
		const sh = this.shares.get(spaceId);
		if (!sh) return;
		this.shares.delete(spaceId);
		sh.mirror.suspend();
		await sh.mirror.stop();
		await sh.space.stop();
		if (rescan) {
			// Left (or lost) for good: a later join starts afresh, rather than reading the old mount's
			// state as "its folder was deleted while closed" and unmounting again.
			await this.opts.store.delete(`mirror/${spaceId}`);
			await this.opts.store.delete(`mountPath/${spaceId}`);
			// The folder's files become private files again.
			if (this.root?.mirror && (await this.opts.vault.exists(sh.mount))) await this.root.mirror.rescan(sh.mount);
		}
		this.sharesChanged.emit();
		this.emitStatus();
	}

	private async mountShare(m: Mount): Promise<void> {
		if (this.starting.has(m.spaceId) || this.stopped) return;
		this.starting.add(m.spaceId);
		const l = this.link(this.hostOf(m));
		let moved = false;
		try {
			let info = l.infos.get(m.spaceId) ?? (await this.cachedInfo(m.spaceId));
			// No info yet, or none of our wrapped keys for the current epoch (another of our devices
			// may have mounted it right after redeeming, before its key upload reached us).
			for (let attempt = 0; !info || !info.keys.some((k) => k.epoch === info!.epoch); attempt++) {
				if (attempt >= 20) throw new Error("this device hasn't received the shared folder's key yet");
				if (attempt) await new Promise((r) => setTimeout(r, Math.min(30_000, 500 * attempt)));
				await waitOnline(l.conn, 24 * 3600_000);
				await this.refreshInfos(l);
				if (!this.mounts?.get(m.spaceId)) return; // unmounted meanwhile (e.g. access removed)
				info = l.infos.get(m.spaceId) ?? null;
			}
			const fresh = !(await this.opts.store.get(`mirror/${m.spaceId}`));
			// Moved meanwhile (the mount sync that saw it skipped us, as we were starting): open it
			// at its new place, with its folder moved there too, or it would look deleted.
			const now = this.mounts?.get(m.spaceId);
			if (!now) return;
			if (now.path !== m.path) {
				await this.followMount(m.path, now.path);
				m = now;
			}
			if (!fresh && !(await this.opts.vault.exists(m.path))) {
				// Moved on another device while we weren't running: move the folder here too.
				const last = await this.opts.store.get<string>(`mountPath/${m.spaceId}`);
				if (last !== undefined && last !== m.path) await this.followMount(last, m.path);
			}
			if (!fresh && !(await this.opts.vault.exists(m.path))) {
				// The mount folder was deleted while we weren't running: that unmounts the share
				// here (as it would live), it must not delete the share's files for everyone.
				this.mounts?.remove(m.spaceId, LOCAL_ORIGIN);
				await this.opts.store.delete(`mirror/${m.spaceId}`);
				await this.opts.store.delete(`mountPath/${m.spaceId}`);
				this.notices.emit({ kind: "preserved", message: `The shared folder "${m.path}" was removed from this vault. Other members still have it; open its invite again to re-add it.` });
				return;
			}
			// The keys the user's other devices trust for this share (from the mount table, in the
			// user's own vault): trust matching keys, and never fall back to trust on first use.
			const anchors = this.mounts?.get(m.spaceId)?.keys ?? m.keys;
			if (anchors) await SpaceSync.addAnchors(this.opts.store, m.spaceId, anchors);
			const space = new SpaceSync(l.conn, this.opts.store, this.opts.identity, info);
			await space.start();
			// And vouch for the keys this device trusts, for the next one.
			space.trustGrew.on(() => this.anchorMount(space));
			this.anchorMount(space);
			const mirror = this.newMirror(l, space, m.path);
			await mirror.start();
			if (!(await this.opts.vault.exists(m.path))) await this.opts.vault.mkdir(m.path);
			if (fresh) {
				// First time on this device: never reconcile against an empty local index, or the
				// files already on disk would be imported as duplicates of the share's entries.
				await waitOnline(l.conn, 24 * 3600_000);
				await this.waitForSeeding(m.spaceId);
				await this.waitForServerState(l, space, 120_000);
			} else await this.waitForServerState(l, space, this.opts.startupWaitMs ?? 8000);
			const to = this.mounts?.get(m.spaceId)?.path;
			if (this.stopped || to !== m.path) {
				mirror.suspend();
				await mirror.stop();
				await space.stop();
				// Moved while we were opening it: follow the move, then open it there (below).
				if (!this.stopped && to !== undefined) {
					await this.followMount(m.path, to);
					moved = true;
				}
				return;
			}
			this.shares.set(m.spaceId, { spaceId: m.spaceId, host: l.host, mount: m.path, space, mirror });
			// Where its folder is here, to follow a move made elsewhere while we're closed.
			await this.opts.store.put(`mountPath/${m.spaceId}`, m.path);
			await mirror.initialReconcile();
			void this.finishSeeding(m.spaceId, space, mirror);
			this.writeProfile(space);
			log.info(`share ${m.spaceId} mounted at ${m.path} from ${l.host}`);
			this.sharesChanged.emit();
			this.emitStatus();
		} catch (e) {
			if (this.stopped) return; // (e.g. stopped while waiting to be online)
			log.error(`could not mount share at ${m.path}`, e);
			this.notices.emit({ kind: "error", message: `Couldn't open the shared folder "${m.path}": ${(e as Error).message}` });
		} finally {
			this.starting.delete(m.spaceId);
			if (moved && this.mounts?.get(m.spaceId)) this.syncMounts();
		}
	}

	/** Record the share keys this device trusts in its mount entry (see Mount.keys). */
	private anchorMount(space: SpaceSync): void {
		if (this.stopped || !this.mounts?.get(space.spaceId)) return;
		const fps = space.trustedFingerprints();
		if (Object.keys(fps).length) this.mounts.addKeys(space.spaceId, fps, LOCAL_ORIGIN);
	}

	/**
	 * Another of the user's devices just shared this folder and is still adding its files to the
	 * share (Mount.seeding): wait for it, or this device, which has the same files on disk, would
	 * add its own copies too and every file would end up twice ("name (abcdef).md"). Gives up after
	 * a while (that device may be gone for good): then the files are added from here.
	 */
	private async waitForSeeding(spaceId: string): Promise<void> {
		if (await this.opts.store.get(`seeding/${spaceId}`)) return; // we're the one adding them
		const waiting = () => !this.stopped && !!this.mounts?.get(spaceId)?.seeding;
		if (!waiting()) return;
		let off = () => {};
		await new Promise<void>((resolve) => {
			const t = setTimeout(resolve, SEEDING_WAIT_MS);
			off = this.mounts!.onChange(() => {
				if (!waiting()) {
					clearTimeout(t);
					resolve();
				}
			});
		});
		off();
	}

	/** On the device that shared the folder: once its files are on the server, let the others go on. */
	private async finishSeeding(spaceId: string, space: SpaceSync, mirror: DiskMirror): Promise<void> {
		if (!(await this.opts.store.get(`seeding/${spaceId}`))) return;
		await mirror.idle();
		if (space.unsentDocs) {
			let off = () => {};
			await new Promise<void>((r) => (off = space.pendingChanged.on(() => space.unsentDocs || r())));
			off();
		}
		if (this.stopped || this.shares.get(spaceId)?.space !== space) return; // (done after the next start)
		this.mounts?.seeded(spaceId, LOCAL_ORIGIN);
		await this.opts.store.delete(`seeding/${spaceId}`);
	}

	/** Follow a mount folder being moved or deleted (before the mirrors see the events). */
	private onVaultEvent(e: { type: string; path: string; oldPath?: string; kind: "file" | "folder" }) {
		if (!this.mounts) return;
		if (e.type === "rename" && e.oldPath) {
			// Obsidian reports a folder's move for the folder, then again for everything inside it:
			// those are part of the folder's move, which was dealt with (and told about) as a whole.
			const old = e.oldPath;
			if (this.folderMoves.some((f) => old.startsWith(f.from + "/") && e.path === f.to + old.slice(f.from.length))) return;
			if (e.kind === "folder") {
				const move = { from: old, to: e.path };
				this.folderMoves.push(move);
				setTimeout(() => this.folderMoves.splice(this.folderMoves.indexOf(move), 1), 1000);
			}
		}
		if (e.type === "rename" && e.oldPath && !(e.kind === "folder" && this.mounts.all().some((m) => within(m.path, e.oldPath!)))) {
			// A move across a shared folder's edge is a copy into the destination plus a delete from the source.
			const from = this.mounts.containing(e.oldPath);
			const to = this.mounts.containing(e.path);
			// (A folder moved to exactly a mount's path is its folder following a move made on another
			// device, see followMount: nothing moved into the shared folder.)
			const following = e.kind === "folder" && !from && to?.path === e.path;
			if (from?.spaceId !== to?.spaceId && !following) {
				const what = e.kind === "folder" ? "folder" : "file";
				const where = to ? `in "${to.path}"` : this.isProfile ? "only on this device" : "private";
				this.notices.emit(
					from
						? {
								kind: "preserved",
								message: `Moved "${e.path}" out of the shared folder "${from.path}": it's now ${where}, and the other members no longer have this ${what}.`,
								paths: [e.path],
								batch: {
									key: `moved-out\0${what}\0${from.path}\0${where}`,
									summary: (n) => `moved ${n} ${what}s out of the shared folder "${from.path}": they're ${where} now, and the other members no longer have them.`,
								},
							}
						: {
								kind: "preserved",
								message: `Moved "${e.path}" into the shared folder "${to!.path}": its members can see this ${what} now.`,
								paths: [e.path],
								batch: { key: `moved-in\0${what}\0${to!.path}`, summary: (n) => `moved ${n} ${what}s into the shared folder "${to!.path}": its members can see them now.` },
							},
				);
			}
		}
		if (e.kind !== "folder") return;
		if (e.type === "rename" && e.oldPath) {
			for (const m of this.mounts.all()) {
				if (!within(m.path, e.oldPath)) continue;
				this.shares.get(m.spaceId)?.mirror.suspend();
				const to = e.path + m.path.slice(e.oldPath.length);
				try {
					this.mounts.set(m.spaceId, to, LOCAL_ORIGIN);
				} catch (err) {
					// Moved somewhere a shared folder can't live (e.g. into another shared folder):
					// it stops being mounted here; its files stay where they were moved.
					this.mounts.remove(m.spaceId, LOCAL_ORIGIN);
					this.notices.emit({ kind: "preserved", message: `${(err as Error).message} The shared folder was removed from this vault; open its invite again to re-add it.`, paths: [to] });
				}
			}
		} else if (e.type === "delete") {
			for (const m of this.mounts.all()) {
				if (!within(m.path, e.path)) continue;
				this.shares.get(m.spaceId)?.mirror.suspend();
				this.mounts.remove(m.spaceId, LOCAL_ORIGIN);
				this.notices.emit({ kind: "preserved", message: `The shared folder "${m.path}" was removed from this vault. Other members still have it; open its invite again to re-add it.` });
			}
		}
	}

	/** Apply what the safety brake paused, in every mounted space. */
	async forceReconcile(): Promise<void> {
		for (const s of this.allSpaces()) await s.mirror.forceReconcile();
		this.paused.clear();
		this.emitStatus();
	}

	/** Bring back synced files missing from this device, in every mounted space. */
	restoreMissing(): void {
		for (const s of this.allSpaces()) s.mirror.restoreMissing();
		this.paused.clear();
		this.emitStatus();
	}

	/** Apply the deletes from other devices held back here (see DiskMirror.applyHeldDeletes). */
	async applyHeldDeletes(): Promise<void> {
		for (const s of this.allSpaces()) await s.mirror.applyHeldDeletes();
	}

	/** Keep this device's copies of files whose deletes were held back, syncing them back everywhere. */
	async keepHeldFiles(): Promise<number> {
		let n = 0;
		for (const s of this.allSpaces()) n += await s.mirror.keepHeldFiles();
		return n;
	}

	/**
	 * Files that were deleted on another device but kept on this one, and so no longer sync (vault
	 * paths, in every mounted space). Conflict copies and other deliberately local files aren't listed.
	 */
	async keptAfterDelete(): Promise<string[]> {
		const out: string[] = [];
		for (const s of this.allSpaces())
			for (const f of await s.mirror.localOnlyFiles()) if (f.reason === "kept-after-delete") out.push(f.path);
		return out;
	}

	/**
	 * Sync files kept after being deleted elsewhere again (`paths`, vault paths; default all of
	 * them): each is added back as a new file, or takes the version another device has at its path by
	 * now. Returns how many were.
	 */
	async resumeLocalOnly(paths?: string[]): Promise<number> {
		let n = 0;
		for (const s of this.allSpaces()) {
			const mine = paths?.filter((p) => this.spaceFor(p) === s);
			if (mine && !mine.length) continue;
			n += await s.mirror.resumeLocalOnly(mine);
		}
		return n;
	}

	private get myKey(): string {
		return b64u(this.opts.identity.signPk);
	}

	/**
	 * Our profile (display name, colour, picture), as kept in our own space's member profiles, so
	 * every device of ours shares it. It's copied into each shared folder's member profiles.
	 */
	myProfile(): MyProfile {
		try {
			const p = JSON.parse(this.root?.space.index.ydoc.getMap<string>("members").get(this.myKey) ?? "{}") as Record<string, unknown>;
			const color = safeColor(p.color, "");
			return { name: safeName(p.name), color: color || undefined, avatar: safeAvatar(p.avatar) ?? undefined };
		} catch {
			return {};
		}
	}

	/** Our profile picture (a small data URL), or undefined. */
	myAvatar(): string | undefined {
		return this.myProfile().avatar;
	}

	/**
	 * Change our profile on all our devices and shared folders. Fields left out are kept; an
	 * avatar of null removes the picture.
	 */
	setProfile(change: { name?: string; color?: string; avatar?: string | null }): void {
		const space = this.root?.space;
		if (!space) throw new Error("Sync isn't running");
		const p = this.myProfile();
		if (change.name !== undefined) p.name = safeName(change.name);
		if (change.color !== undefined) p.color = safeColor(change.color, "") || undefined;
		if (change.avatar !== undefined) p.avatar = safeAvatar(change.avatar) ?? undefined;
		const members = space.index.ydoc.getMap<string>("members");
		const v = JSON.stringify(p); // (undefined fields drop out)
		if (members.get(this.myKey) !== v) space.index.ydoc.transact(() => members.set(this.myKey, v), LOCAL_ORIGIN);
		// (The members observer republishes to shares.)
	}

	/** Set (or with null, remove) our profile picture on all our devices and shared folders. */
	setAvatar(dataUrl: string | null): void {
		this.setProfile({ avatar: dataUrl });
	}

	/** Write this user's display name, colour and picture into a share's member profiles. */
	private writeProfile(space: SpaceSync) {
		const local = this.opts.profile?.();
		if (!local || !space.canWrite()) return;
		const mine = this.myProfile();
		const p = { name: mine.name ?? local.name, color: mine.color ?? local.color, ...(mine.avatar ? { avatar: mine.avatar } : {}) };
		const members = space.index.ydoc.getMap<string>("members");
		const v = JSON.stringify(p);
		if (members.get(this.myKey) !== v) space.index.ydoc.transact(() => members.set(this.myKey, v), LOCAL_ORIGIN);
	}

	/** Re-publish the profile (after the user changes name, colour or picture). */
	updateProfile(): void {
		for (const sh of this.shares.values()) this.writeProfile(sh.space);
	}

	// ───────────── sharing ─────────────

	private shareLink(spaceId: string): HostLink {
		const sh = this.shares.get(spaceId);
		const m = this.mounts?.get(spaceId);
		return sh ? this.link(sh.host) : m ? this.link(this.hostOf(m)) : this.primary;
	}

	private infoOf(spaceId: string): SpaceInfo | undefined {
		return this.shareLink(spaceId).infos.get(spaceId) ?? this.shares.get(spaceId)?.space.info;
	}

	/** Turn a private folder into a share owned by this user (on the user's own host). */
	async shareFolder(folder: string, name: string): Promise<string> {
		const root = this.root;
		if (!root?.mirror || !this.mounts) throw new Error(this.isProfile ? "Only folders in your own vault can be shared; you're using Tezca as a guest." : "Sync isn't running");
		if (this.mounts.containing(folder)) throw new Error("This folder is already inside a shared folder");
		if (this.mounts.all().some((m) => within(m.path, folder))) throw new Error("This folder contains a shared folder");
		if (!(await this.opts.vault.exists(folder))) throw new Error("Folder not found");
		const problem = mountPathProblem(folder, this.mounts.all());
		if (problem) throw new Error(problem);
		const l = this.primary;
		await waitOnline(l.conn, 15_000);
		const info = await createSpace(l.conn, this.opts.identity, name, SpaceKind.SHARE, this.opts.store);
		l.infos.set(info.spaceId, info);
		await this.opts.store.put(`spaceinfo/${info.spaceId}`, toBinary(SpaceInfoSchema, info));
		// This device adds the folder's files to the share; the user's other devices wait for that.
		await this.opts.store.put(`seeding/${info.spaceId}`, true);
		await root.mirror.handOver(folder, () => this.mounts!.set(info.spaceId, folder, LOCAL_ORIGIN, undefined, true));
		return info.spaceId;
	}

	/** Create a single-use invite link for a share. */
	async createInvite(spaceId: string, role: "editor" | "viewer", ttlSeconds?: number): Promise<string> {
		const sh = this.shares.get(spaceId);
		if (!sh) throw new Error("Not mounted");
		const l = this.shareLink(spaceId);
		const secret = randomBytes(32);
		const keys = [];
		for (let e = 0; e <= sh.space.currentEpoch(); e++) keys.push({ epoch: e, wrapped: wrapForInvite(secret, spaceId, e, sh.space.keyFor(e)) });
		const res = await l.shareApi.createInvite(spaceId, role, keys, ttlSeconds);
		return l.shareApi.link(res.token, secret);
	}

	/**
	 * Redeem a share invite (on any host: on a host where we have no account we join as a guest),
	 * keep the keys for this user's devices, and mount it.
	 */
	async joinShare(token: string, secretB64u: string, mountPath: (shareName: string) => Promise<string | null>, host = this.primary.host): Promise<string | null> {
		const secret = fromB64u(secretB64u);
		// Redeem before connecting: on a host where we have no account yet, a connection opened
		// first would be refused (and refusals aren't retried). The body-signed form works whether
		// or not we're already a user there.
		const res = await new ShareApi(new HostApi(normalizeHost(host), this.http), this.opts.identity).redeemAsGuest(token);
		const l = this.link(host);
		if (l.conn.status === "unauthorized") l.conn.start(); // refused before we were a user; try again
		const keys = res.keys.map((k) => ({ epoch: k.epoch, key: unwrapInvite(secret, res.space_id, k.epoch, fromB64u(k.wrapped)) }));
		await l.shareApi.putKeys(res.space_id, keys.map((k) => ({ epoch: k.epoch, wrapped: wrapKey(k.key, this.opts.identity.boxPk) })));
		await waitOnline(l.conn, 20_000).catch(() => undefined);
		await this.refreshInfos(l);
		// The invite's keys are authenticated by its secret: trust exactly those (and the owners
		// listed now, to accept their future key rotations).
		const prev = await this.opts.store.get<TrustState>(`keytrust/${res.space_id}`);
		if (!prev || prev.bootstrapping) {
			const owners = (l.infos.get(res.space_id)?.members ?? []).filter((m) => m.role === SpaceRole.OWNER).map((m) => b64u(m.signPk));
			const epochs = [...new Set([...(prev?.epochs ?? []), ...keys.map((k) => k.epoch)])];
			const top = Math.max(...epochs);
			const rec: TrustState = { epochs, owners: [...new Set([...(prev?.owners ?? []), ...owners])], ceiling: Math.max(...keys.map((k) => k.epoch)), highest: top };
			// Older epochs' writes are history: accept them only up to where the docs stand now.
			if (top > Math.min(...epochs)) rec.pendingCut = top;
			await this.opts.store.put(`keytrust/${res.space_id}`, rec);
		}
		// Vouch for these keys to the user's other devices too (in the mount entry).
		const fps = Object.fromEntries(keys.map((k) => [String(k.epoch), keyFingerprint(k.key)]));
		await SpaceSync.addAnchors(this.opts.store, res.space_id, fps);
		if (this.mounts?.get(res.space_id)) {
			this.mounts.addKeys(res.space_id, fps, LOCAL_ORIGIN);
			return this.mounts.get(res.space_id)!.path; // already mounted
		}
		const info = l.infos.get(res.space_id);
		const name = info ? new SpaceSync(l.conn, this.opts.store, this.opts.identity, info).meta?.name : undefined;
		const path = await mountPath(safeFolderName(name ?? "Shared"));
		if (!path) return null;
		const problem = mountPathProblem(path, this.mounts!.all());
		if (problem) throw new Error(problem);
		this.mounts!.set(res.space_id, path, LOCAL_ORIGIN, l === this.primary ? undefined : l.host);
		this.mounts!.addKeys(res.space_id, fps, LOCAL_ORIGIN);
		return path;
	}

	/** Members of a mounted share, with names from their profiles. */
	members(spaceId: string): ShareMember[] {
		const sh = this.shares.get(spaceId);
		const info = this.infoOf(spaceId);
		if (!info) return [];
		const profiles = sh?.space.index.ydoc.getMap<string>("members");
		const me = b64u(this.opts.identity.signPk);
		return info.members.map((m) => {
			const k = b64u(m.signPk);
			let prof: { name?: string; color?: string; avatar?: string } = {};
			try {
				prof = JSON.parse(profiles?.get(k) ?? "{}");
			} catch {
				/* ignore */
			}
			// Profiles are written by members themselves (or anyone who can edit): validate them.
			const color = typeof prof.color === "string" ? safeColor(prof.color, "") || undefined : undefined;
			return { signPk: m.signPk, role: m.role, name: safeName(prof.name), color, avatar: safeAvatar(prof.avatar) ?? undefined, isMe: k === me };
		});
	}

	/** Community plugins a shared folder's members recommend to whoever joins it. */
	recommendedPlugins(spaceId: string): RecommendedPlugin[] {
		const map = this.shares.get(spaceId)?.space.index.ydoc.getMap<string>("plugins");
		const out: RecommendedPlugin[] = [];
		map?.forEach((v, id) => {
			try {
				const p = JSON.parse(v) as Partial<RecommendedPlugin>;
				if (typeof p.name === "string") out.push({ id, name: p.name, author: typeof p.author === "string" ? p.author : undefined });
			} catch {
				/* ignore malformed */
			}
		});
		return out.sort((a, b) => a.name.localeCompare(b.name));
	}

	/** Replace a shared folder's recommended plugins (members who can edit). */
	setRecommendedPlugins(spaceId: string, plugins: RecommendedPlugin[]): void {
		const space = this.shares.get(spaceId)?.space;
		if (!space) throw new Error("That shared folder isn't mounted here");
		if (!space.canWrite()) throw new Error("Only members who can edit can change the recommended plugins");
		const map = space.index.ydoc.getMap<string>("plugins");
		const want = new Map(plugins.filter((p) => /^[a-z0-9-_.]+$/i.test(p.id)).map((p) => [p.id, JSON.stringify({ name: p.name, author: p.author })]));
		space.index.ydoc.transact(() => {
			for (const id of [...map.keys()]) if (!want.has(id)) map.delete(id);
			for (const [id, v] of want) if (map.get(id) !== v) map.set(id, v);
		}, LOCAL_ORIGIN);
	}

	roleIn(spaceId: string): ShareRole | null {
		const info = this.infoOf(spaceId);
		return info ? ROLE_NAMES[info.role] ?? null : null;
	}

	/** The host a mounted share lives on. */
	hostOfShare(spaceId: string): string {
		return this.shareLink(spaceId).host;
	}

	async setRole(spaceId: string, signPk: Uint8Array, role: ShareRole): Promise<void> {
		const l = this.shareLink(spaceId);
		await l.shareApi.setRole(spaceId, signPk, role);
		await this.refreshInfos(l);
		// Vouch for a new owner, so other members' devices accept the keys they rotate.
		if (role === "owner") await this.inShareIndex(l, spaceId, (space) => space.recordOwner(b64u(signPk)));
	}

	/** Remove a member, then rotate the space key so they can't read anything new. */
	async removeMember(spaceId: string, signPk: Uint8Array): Promise<void> {
		await this.shareLink(spaceId).shareApi.removeMember(spaceId, signPk);
		await this.rotateKey(spaceId);
	}

	/** New epoch key, wrapped for every current member. */
	async rotateKey(spaceId: string): Promise<void> {
		const l = this.shareLink(spaceId);
		await this.refreshInfos(l);
		const info = l.infos.get(spaceId);
		if (!info) throw new Error("Not a member of this share");
		const key = newSpaceKey();
		const epoch = info.epoch + 1;
		// Remember first that we made this key, so it still gets committed if we're interrupted.
		await SpaceSync.rememberOwnKey(this.opts.store, spaceId, epoch, key);
		await l.shareApi.rotate(
			spaceId,
			epoch,
			info.members.map((m) => ({ signPk: m.signPk, wrapped: wrapKey(key, m.boxPk) })),
		);
		await this.refreshInfos(l);
		// Commit to the new key (signed), so members' devices accept it from us and not from the host.
		await this.inShareIndex(l, spaceId, (space) => space.trustOwnKey(epoch, key));
		this.mounts?.addKeys(spaceId, { [epoch]: keyFingerprint(key) }, LOCAL_ORIGIN);
	}

	/**
	 * Run `fn` on a share's space: the mounted one, or, for a share that isn't mounted on this
	 * device, the space opened just long enough to write to its index.
	 */
	private async inShareIndex(l: HostLink, spaceId: string, fn: (space: SpaceSync) => void | Promise<void>): Promise<void> {
		// Being mounted (or opened for this) right now: wait a little for that to finish.
		for (const end = Date.now() + 15_000; this.starting.has(spaceId) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
		const mounted = this.shares.get(spaceId);
		if (mounted) return void (await fn(mounted.space));
		if (this.starting.has(spaceId) || this.stopped) {
			// (A key we made is still committed when the share next opens: it's remembered.)
			log.warn(`couldn't update the index of ${spaceId} now: it's still being opened`);
			return;
		}
		const info = l.infos.get(spaceId);
		if (!info) return;
		this.starting.add(spaceId);
		const space = new SpaceSync(l.conn, this.opts.store, this.opts.identity, info);
		const wait = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
		try {
			await space.start();
			await waitOnline(l.conn, 15_000).catch(() => undefined);
			await wait(space.index.whenSynced(), 15_000);
			await fn(space);
			// Until what we wrote reaches the server (or we give up; it's kept and sent next time).
			for (const end = Date.now() + 15_000; space.index.hasPending && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
		} finally {
			await space.stop();
			this.starting.delete(spaceId);
			if (this.mounts?.get(spaceId)) this.syncMounts(); // in case mounting it was skipped meanwhile
		}
	}

	/**
	 * Remove someone from this user's host (admins). Shared folders this user owns that they
	 * were in get a new key, so they can't read anything written from now on.
	 */
	async removeHostUser(signPk: Uint8Array): Promise<void> {
		const l = this.primary;
		await this.refreshInfos(l);
		const owned = [...l.infos.values()].filter(
			(i) => i.kind === SpaceKind.SHARE && i.role === SpaceRole.OWNER && i.members.some((m) => b64u(m.signPk) === b64u(signPk)),
		);
		await l.api.removeUser(this.opts.identity, signPk);
		for (const i of owned) await this.rotateKey(i.spaceId).catch((e) => log.warn(`couldn't rotate ${i.spaceId} after removing a user`, e));
		await this.refreshInfos(l);
	}

	/** Names for people we share folders with (sign pk b64u → name). */
	knownNames(): Map<string, string> {
		const out = new Map<string, string>();
		for (const sh of this.shares.values()) for (const m of this.members(sh.spaceId)) if (m.name) out.set(b64u(m.signPk), m.name);
		return out;
	}

	/** Leave a share: this user's devices unmount it and keep the files. */
	async leaveShare(spaceId: string): Promise<void> {
		const l = this.shareLink(spaceId);
		await l.shareApi.removeMember(spaceId, this.opts.identity.signPk);
		await this.refreshInfos(l);
	}

	// ───────────── status ─────────────

	private emitStatus() {
		this.status.emit(this.currentStatus());
	}

	currentStatus(): EngineStatus {
		const all = this.allSpaces();
		const links = [...this.hosts.values()];
		// Worst connection wins, so a share on an unreachable host shows up.
		const order: ConnStatus[] = ["unauthorized", "update-required", "offline", "connecting", "online"];
		const conn = links.map((l) => l.conn.status).sort((a, b) => order.indexOf(a) - order.indexOf(b))[0] ?? "offline";
		return {
			conn,
			ready: this.root ? (this.root.mirror ? this.root.mirror.isReady : true) : false,
			busy: all.some((s) => s.mirror.pendingWork > 0),
			unsent: all.reduce((n, s) => n + s.space.unsentDocs, 0),
			paused: all.some((s) => this.paused.has(s.mirror)),
			heldDeletes: all.reduce((n, s) => n + s.mirror.heldDeletes, 0),
		};
	}

	/** Wait until local work is flushed (used by tests/simulator). */
	async idle(): Promise<void> {
		await this.mountQueue.catch(() => undefined);
		for (const s of this.allSpaces()) await s.mirror.idle();
	}

	/** Stop everything. Never throws: what fails to shut down is logged, and the rest still stops. */
	async stop(): Promise<void> {
		this.stopped = true;
		const attempt = async (what: string, fn: () => unknown) => {
			try {
				await fn();
			} catch (e) {
				log.error(`couldn't stop ${what}`, e);
			}
		};
		try {
			for (const off of this.offs) await attempt("a listener", off);
			for (const s of this.allSpaces()) {
				await attempt(`the mirror of ${s.spaceId}`, async () => {
					s.mirror.suspend();
					await s.mirror.stop();
				});
				await attempt(`space ${s.spaceId}`, () => s.space.stop());
			}
			const root = this.root;
			if (root && !root.mirror) await attempt(`space ${root.spaceId}`, () => root.space.stop());
		} finally {
			this.shares.clear();
			for (const l of this.hosts.values()) {
				for (const off of l.offs) await attempt("a listener", off);
				l.conn.stop();
			}
		}
	}
}
