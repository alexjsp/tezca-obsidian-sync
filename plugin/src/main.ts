import { Notice, Platform, Plugin, addIcon, requestUrl, setIcon, MarkdownView, TFile, TFolder, type ObsidianProtocolData } from "obsidian";
import type { EditorView } from "@codemirror/view";
import { HostConnection } from "./core/connection";
import {
	b64u,
	fromB64u,
	identityFromSeed,
	initCrypto,
	newIdentity,
	randomBytes,
	recoveryKey,
	seedFromRecovery,
	keyFingerprint,
	type Identity,
} from "./core/crypto";
import { anyConfig } from "./core/config-sync";
import { SyncEngine, type EngineStatus } from "./core/engine";
import {
	HostApi,
	HttpError,
	ShareApi,
	accountSpaces,
	createRootSpace,
	friendlyError,
	hostRoleName,
	httpResponse,
	linkParams,
	normalizeHost,
	parseDeepLink,
	type HttpFn,
} from "./core/setup";
import { SpaceSync } from "./core/space";
import { IdbStore } from "./core/store";
import { log } from "./core/util";
import type { AuthOk } from "./proto/tezca/v1/sync_pb";
import { DeletedFilesModal, HistoryModal } from "./obsidian/history-modal";
import { ShareModal } from "./obsidian/share-modal";
import { EditorBindings } from "./obsidian/editor";
import { renderAvatar } from "./obsidian/avatar";
import { mountPathProblem, safeFolderName } from "./core/mounts";
import { PROFILE_COLORS, ProfileModal } from "./obsidian/profile-modal";
import { PluginInstaller } from "./obsidian/plugin-installer";
import { InstallRecommendedModal } from "./obsidian/recommended-plugins";
import { KeptFilesModal } from "./obsidian/kept-files-modal";
import { LinkModal, RecoveryKeyModal, choose, confirm, form } from "./obsidian/modals";
import { TezcaSettingTab } from "./obsidian/settings";
import { NoticeBatcher } from "./obsidian/notice-batch";
import { showBatch } from "./obsidian/notices";
import { statusBarText, statusLabel, type StatusState } from "./obsidian/status";
import { ObsidianVault } from "./obsidian/vault-adapter";
import { settingsFrom, type TezcaSettings } from "./settings-data";

export type { TezcaSettings } from "./settings-data";

/** Monochrome take on assets/icon.svg (an obsidian mirror) for Obsidian's 100×100 icon grid. */
const TEZCA_ICON = `<ellipse cx="50" cy="50" rx="34" ry="42" fill="none" stroke="currentColor" stroke-width="8"/><ellipse cx="50" cy="50" rx="23" ry="31" fill="currentColor" opacity="0.35"/><path d="M38 66 L62 30" stroke="currentColor" stroke-width="4" stroke-linecap="round" opacity="0.8"/>`;

/** A share invite a guest join redeemed, kept (with the identity) until its folder is mounted. */
interface PendingJoin {
	host: string;
	token: string;
	k: string;
}

const COLORS = PROFILE_COLORS;
const KEYSTORE = "tezca-keys";

const obsidianHttp: HttpFn = async ({ method, url, headers, body }) => {
	const raw = body instanceof Uint8Array ? body.slice().buffer : body;
	const res = await requestUrl({ url, method, headers, body: raw, throw: false });
	return httpResponse(res.status, new Uint8Array(res.arrayBuffer));
};

export default class TezcaPlugin extends Plugin {
	declare settings: TezcaSettings;
	engine: SyncEngine | null = null;
	identity: Identity | null = null;
	editors!: EditorBindings;
	installer!: PluginInstaller;
	private statusEl: HTMLElement | null = null;
	private presenceEl: HTMLElement | null = null;
	private lastStatus: EngineStatus | null = null;
	private keystore: IdbStore | null = null;
	private vaultStore: IdbStore | null = null;
	settingTab!: TezcaSettingTab;

	async onload() {
		await initCrypto();
		await this.loadSettings();
		log.level = this.settings.debug ? "debug" : "info";

		this.installer = new PluginInstaller(this.app, this.manifest.id, () => this.settings.installRecommendedPlugins);
		this.editors = new EditorBindings(
			() => this.engine,
			() => ({
				name: this.settings.displayName || this.settings.deviceName,
				color: this.settings.color,
				pk: this.identity ? b64u(this.identity.signPk) : undefined,
			}),
		);
		this.registerEditorExtension(this.editors.extension());

		addIcon("tezca", TEZCA_ICON);
		this.addRibbonIcon("tezca", "Tezca Sync", () => this.openSettings());

		this.statusEl = this.addStatusBarItem();
		this.statusEl.addClass("tezca-status");
		this.statusEl.addEventListener("click", () => this.onStatusClick());
		this.renderStatus();
		this.presenceEl = this.addStatusBarItem();
		this.presenceEl.addClass("tezca-presence");
		this.registerInterval(window.setInterval(() => this.renderPresence(), 2000));

		this.settingTab = new TezcaSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.registerObsidianProtocolHandler("tezca", (params) => void this.handleDeepLink(params));

		this.addCommand({
			id: "reconnect",
			name: "Reconnect to sync server",
			checkCallback: (checking) => {
				const engine = this.engine;
				if (!engine) return false;
				if (!checking) engine.conn.reconnectNow();
				return true;
			},
		});
		this.addCommand({ id: "pair-device", name: "Pair another device", callback: () => void this.pairDevice() });
		this.addCommand({
			id: "force-reconcile",
			name: "Force full reconcile (apply changes the safety brake paused)",
			checkCallback: (checking) => {
				if (!this.engine) return false;
				if (!checking) void this.forceReconcile();
				return true;
			},
		});
		this.addCommand({
			id: "restore-missing",
			name: "Restore files missing from this device",
			checkCallback: (checking) => {
				if (!this.engine) return false;
				if (!checking) this.restoreMissing();
				return true;
			},
		});
		this.addCommand({
			id: "keep-held-files",
			name: "Keep files another device deleted at once (sync them back everywhere)",
			checkCallback: (checking) => {
				if (!this.engine?.currentStatus().heldDeletes) return false;
				if (!checking) void this.keepHeldFiles();
				return true;
			},
		});
		this.addCommand({
			id: "apply-held-deletes",
			name: "Apply deletes another device made at once",
			checkCallback: (checking) => {
				if (!this.engine?.currentStatus().heldDeletes) return false;
				if (!checking) void this.applyHeldDeletes();
				return true;
			},
		});
		this.addCommand({
			id: "sync-kept-files",
			name: "Sync files kept after being deleted elsewhere",
			checkCallback: (checking) => {
				if (!this.engine?.mirror?.isReady) return false;
				if (!checking) this.reviewKeptFiles();
				return true;
			},
		});
		this.addCommand({ id: "show-recovery-phrase", name: "Show recovery key", callback: () => void this.showRecoveryKey() });
		this.addCommand({
			id: "file-history",
			name: "Show version history of the current file",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				const mirror = file ? this.engine?.spaceFor(file.path)?.mirror : undefined;
				if (!file || !mirror?.isReady) return false;
				if (!checking) new HistoryModal(this.app, mirror, file).open();
				return true;
			},
		});
		this.addCommand({
			id: "recently-deleted",
			name: "Show recently deleted files",
			checkCallback: (checking) => {
				// The shared folder the active file is in, or the private vault.
				const file = this.app.workspace.getActiveFile();
				const mirror = (file ? this.engine?.spaceFor(file.path) : this.engine?.root)?.mirror;
				if (!mirror?.isReady) return false;
				if (!checking) {
					const share = file ? this.engine?.spaceFor(file.path) : null;
					const scope =
						share && share !== this.engine?.root
							? `in "${share.space.meta?.name ?? share.mount}"`
							: this.engine?.mounts?.all().length
								? "in this vault (outside shared folders)"
								: "in this vault";
					new DeletedFilesModal(this.app, mirror, scope).open();
				}
				return true;
			},
		});
		this.addCommand({
			id: "manage-share",
			name: "Manage the shared folder of the current file",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				const sh = file ? this.engine?.spaceFor(file.path) : null;
				if (!sh || sh === this.engine?.root) return false;
				if (!checking) new ShareModal(this.app, this.engine!, sh.spaceId, this.installer).open();
				return true;
			},
		});
		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				const engine = this.engine;
				if (!engine?.mirror?.isReady) return;
				if (file instanceof TFile) {
					const mirror = engine.spaceFor(file.path)?.mirror;
					if (!mirror) return;
					menu.addItem((item) =>
						item
							.setTitle("Version history")
							.setIcon("history")
							.onClick(() => new HistoryModal(this.app, mirror, file).open()),
					);
					return;
				}
				if (!(file instanceof TFolder) || file.isRoot()) return;
				const mount = engine.mounts?.all().find((m) => m.path === file.path);
				if (mount) {
					menu.addItem((item) =>
						item
							.setTitle("Manage shared folder…")
							.setIcon("users")
							.onClick(() => new ShareModal(this.app, engine, mount.spaceId, this.installer).open()),
					);
				} else if (!engine.isProfile && !engine.mounts?.containing(file.path) && !engine.mounts?.all().some((m) => m.path.startsWith(file.path + "/"))) {
					menu.addItem((item) =>
						item
							.setTitle("Share folder…")
							.setIcon("users")
							.onClick(() => void this.shareFolder(file.path)),
					);
				}
			}),
		);

		this.registerEvent(this.app.workspace.on("layout-change", () => this.rebindOpenEditors()));
		this.registerEvent(this.app.workspace.on("file-open", () => this.rebindOpenEditors()));
		this.registerDomEvent(window, "online", () => this.engine?.conn.reconnectNow());
		this.registerInterval(window.setInterval(() => void this.engine?.space?.flush(), 30_000));
		this.app.workspace.onLayoutReady(() => {
			void this.startEngine();
			if (!this.settings.profileAsked) this.editProfile(true);
		});
	}

	async onunload() {
		await this.stopEngine();
		this.keystore?.close();
	}

	// ───────────── settings & identity ─────────────

	/** Open this plugin's settings tab. */
	openSettings() {
		const setting = (this.app as unknown as { setting: { open(): void; openTabById(id: string): void } }).setting;
		setting.open();
		setting.openTabById(this.manifest.id);
	}

	/** Set up for this vault, but this device doesn't have the identity key (seen at the last start). */
	identityMissing = false;

	async loadSettings() {
		this.settings = settingsFrom(await this.loadData());
		let dirty = false;
		if (!this.settings.deviceId) {
			this.settings.deviceId = b64u(randomBytes(12));
			dirty = true;
		}
		if (!this.settings.deviceName) {
			this.settings.deviceName = Platform.isMobile ? "Mobile" : Platform.isMacOS ? "Mac" : Platform.isWin ? "Windows" : "Desktop";
			dirty = true;
		}
		if (!this.settings.color) {
			this.settings.color = COLORS[Math.floor(Math.random() * COLORS.length)];
			dirty = true;
		}
		if (dirty) await this.saveSettings();
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	get isConfigured(): boolean {
		return !!(this.settings.host && this.settings.spaceId);
	}

	private async keys(): Promise<IdbStore> {
		if (!this.keystore) this.keystore = await IdbStore.open(KEYSTORE);
		return this.keystore;
	}

	/** The identity seed lives in IndexedDB (never in data.json, which other sync tools may copy). */
	async loadIdentity(): Promise<Identity | null> {
		const seed = await (await this.keys()).get<Uint8Array>(`identity/${this.settings.deviceId}`);
		return seed ? identityFromSeed(seed) : null;
	}

	async saveIdentity(id: Identity) {
		await (await this.keys()).put(`identity/${this.settings.deviceId}`, id.seed);
		this.identity = id;
	}

	// ───────────── engine ─────────────

	/** This user's picture: from sync once it's running, else one chosen before setup. */
	currentAvatar(): string | null {
		return this.engine?.myAvatar() ?? (this.settings.pendingAvatar || null);
	}

	/**
	 * Fill in the synced profile from this device: a picture chosen on the welcome screen before sync
	 * was set up, and the name and colour (kept per device before they synced). Only once the synced
	 * profile has arrived, or this device's would replace it.
	 */
	private async seedProfile(engine: SyncEngine) {
		const root = engine.root;
		if (!root) return;
		await root.space.index.whenSynced();
		if (this.engine !== engine) return;
		const mine = engine.myProfile();
		const fill: { name?: string; color?: string; avatar?: string } = {};
		if (!mine.name && this.settings.displayName) fill.name = this.settings.displayName;
		if (!mine.color && this.settings.color) fill.color = this.settings.color;
		if (!mine.avatar && this.settings.pendingAvatar) fill.avatar = this.settings.pendingAvatar;
		if (Object.keys(fill).length) engine.setProfile(fill);
		if (this.settings.pendingAvatar && engine.myAvatar()) this.settings.pendingAvatar = "";
		this.adoptProfile();
		await this.saveSettings();
	}

	/** Take the synced name and colour (changed here or on another device) into this device's settings. */
	private adoptProfile() {
		const p = this.engine?.myProfile();
		if (p && ((p.name && p.name !== this.settings.displayName) || (p.color && p.color !== this.settings.color))) {
			if (p.name) this.settings.displayName = p.name;
			if (p.color) this.settings.color = p.color;
			void this.saveSettings();
			this.editors.updateUser();
		}
		this.settingTab.refreshProfile();
	}

	/** The profile screen: on first run (welcome) and from settings. */
	editProfile(welcome: boolean) {
		new ProfileModal(
			this.app,
			{ name: this.settings.displayName, color: this.settings.color, avatar: this.currentAvatar() },
			{
				welcome,
				save: async (p) => {
					this.settings.displayName = p.name;
					this.settings.color = p.color;
					if (this.engine?.root) {
						// Synced to all this user's devices (and their shared folders).
						this.engine.setProfile({ name: p.name, color: p.color, ...(p.avatar !== undefined ? { avatar: p.avatar } : {}) });
						if (p.avatar !== undefined) this.settings.pendingAvatar = "";
					} else if (p.avatar !== undefined) this.settings.pendingAvatar = p.avatar ?? "";
					await this.saveSettings();
					this.editors.updateUser();
					this.engine?.updateProfile();
					this.settingTab.refreshProfile();
				},
				onClose: () => {
					if (this.settings.profileAsked) return;
					this.settings.profileAsked = true; // asked once; it's in settings from now on
					void this.saveSettings();
				},
			},
		).open();
	}

	/** Engine starts and stops run one at a time (a stop closes the store a start may be using). */
	private engineOps: Promise<void> = Promise.resolve();
	private startQueued = false;

	/** (Re)start sync. A burst of calls (e.g. several settings toggled quickly) restarts once. */
	startEngine(): Promise<void> {
		if (this.startQueued) return this.engineOps;
		this.startQueued = true;
		this.engineOps = this.engineOps
			.then(() => {
				this.startQueued = false;
				return this.startEngineNow();
			})
			.catch((e) => log.error("engine start failed", e));
		return this.engineOps;
	}

	stopEngine(): Promise<void> {
		this.engineOps = this.engineOps.then(() => this.stopEngineNow()).catch((e) => log.error("engine stop failed", e));
		return this.engineOps;
	}

	private async startEngineNow() {
		await this.stopEngineNow();
		if (!this.isConfigured) {
			// A guest join that stopped part way (offline, Obsidian closed): carry on from where it got to.
			if (this.guestJoinUnfinished) void this.finishGuestJoin();
			return this.renderStatus();
		}
		this.identity = await this.loadIdentity();
		this.identityMissing = !this.identity;
		if (!this.identity) {
			new Notice("Tezca: this device's key is missing. Restore it with your recovery key, or pair from another device, in Tezca's settings.", 10000);
			this.settingTab.display();
			return this.renderStatus();
		}
		this.vaultStore = await IdbStore.open(`tezca-vault-${this.settings.deviceId}`);
		const engine = new SyncEngine({
			host: this.settings.host,
			identity: this.identity,
			deviceId: this.settings.deviceId,
			deviceName: this.settings.deviceName,
			spaceId: this.settings.spaceId,
			store: this.vaultStore,
			vault: new ObsidianVault(this.app, anyConfig(this.settings.configSync), Platform.isDesktopApp),
			clientVersion: this.manifest.version,
			isBound: (p) => this.editors.isBound(p),
			http: obsidianHttp,
			profile: () => ({ name: this.settings.displayName || this.settings.deviceName, color: this.settings.color }),
			config: { dir: this.app.vault.configDir, categories: this.settings.configSync, ownPluginId: this.manifest.id },
		});
		this.engine = engine;
		engine.status.on((s) => {
			this.lastStatus = s;
			this.renderStatus();
		});
		let lastConfigNotice = 0;
		const batcher = new NoticeBatcher((items) => showBatch(this.app, items));
		engine.sharesChanged.on(() => this.editors.refreshAccess());
		engine.docReplaced.on((doc) => this.editors.rebindDoc(doc));
		engine.profileChanged.on(() => this.adoptProfile());
		// An admin can change this account's role; the host then reconnects us with the new one.
		const syncRole = (ok: AuthOk) => {
			const role = hostRoleName(ok.role);
			if (!role || role === this.settings.hostRole) return;
			this.settings.hostRole = role;
			void this.saveSettings();
			this.settingTab.display();
		};
		engine.primary.conn.online.on(syncRole);
		if (engine.primary.conn.authInfo) syncRole(engine.primary.conn.authInfo);
		engine.notices.on((n) => {
			if (n.kind === "config") {
				// One reminder per burst of settings changes.
				if (Date.now() - lastConfigNotice < 60_000) return;
				lastConfigNotice = Date.now();
				this.reloadNotice();
				return;
			}
			if (n.kind === "brake") {
				this.brakeMessage = n.message;
				this.showBrakeChoice();
			} else if (n.kind === "held-deletes") {
				this.heldMessage = n.message;
				this.showHeldChoice();
			} else batcher.add(n);
		});
		engine.conn.statusChanged.on((s) => {
			if (s === "unauthorized")
				new Notice(
					`Tezca: the server rejected this device's identity. This account may have been removed from ${hostName(this.settings.host)}. Ask its admin, or restore with your recovery key in Settings → Tezca Sync.`,
					10000,
				);
			if (s === "update-required") new Notice("Tezca: the server runs a different protocol version. Update the plugin or the server.", 10000);
		});
		this.renderStatus();
		try {
			await engine.start();
		} catch (e) {
			log.error("engine start failed", e);
			new Notice(`Tezca: could not start sync: ${(e as Error).message}`, 10000);
			return;
		}
		if (this.engine !== engine) return;
		void this.seedProfile(engine);
		void this.mountPendingJoin(engine);
		this.rebindOpenEditors();
	}

	private rebindOpenEditors() {
		if (!this.engine?.mirror?.isReady) return;
		const views: EditorView[] = [];
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) {
				// @ts-expect-error: `cm` is the CodeMirror 6 EditorView (undocumented but stable)
				const cm = leaf.view.editor?.cm as EditorView | undefined;
				if (cm) views.push(cm);
			}
		});
		this.editors.rebindViews(views);
	}

	/** "Settings changed elsewhere" notice; tapping it saves sync state and reloads Obsidian. */
	private reloadNotice() {
		const notice = new Notice(`Tezca: settings changed on another device. ${Platform.isMobile ? "Tap" : "Click"} here to reload Obsidian and apply them.`, 15000);
		notice.noticeEl.addEventListener("click", () => {
			void (async () => {
				await this.stopEngine();
				(this.app as unknown as { commands: { executeCommandById(id: string): boolean } }).commands.executeCommandById("app:reload");
			})();
		});
	}

	private async stopEngineNow() {
		this.editors?.unbindAll();
		const e = this.engine;
		this.engine = null;
		try {
			if (e) await e.stop();
		} finally {
			this.vaultStore?.close();
			this.vaultStore = null;
		}
		this.lastStatus = null;
		this.renderStatus();
	}

	renderStatus() {
		const el = this.statusEl;
		if (!el) return;
		let text: string;
		let cls: StatusState;
		if (!this.isConfigured) [text, cls] = ["Tezca: not set up", "off"];
		else if (this.identityMissing) [text, cls] = ["Tezca: this device's key is missing", "err"];
		else if (!this.engine) [text, cls] = ["Tezca: stopped", "off"];
		else {
			const [label, state] = statusLabel(this.lastStatus ?? this.engine.currentStatus());
			[text, cls] = [statusBarText(label), state];
		}
		// All's well: just the dot (hover for the text). Anything else says what's going on.
		el.empty();
		el.createSpan({ cls: "tezca-status-dot" });
		if (cls !== "ok") el.createSpan({ cls: "tezca-status-text", text });
		el.dataset.state = cls;
		let label = cls === "paused" ? `${text}. ${Platform.isMobile ? "Tap" : "Click"} for what to do.` : text;
		const remind = this.recoveryKeyReminder;
		if (remind) {
			const warn = el.createSpan({ cls: "tezca-status-warn" });
			setIcon(warn.createSpan({ cls: "tezca-status-warn-icon" }), "key-round");
			warn.createSpan({ text: "Save your recovery key" });
			label += ". You haven't confirmed you saved your recovery key.";
		}
		el.setAttr("aria-label", label);
		el.toggleClass("mod-clickable", cls === "paused" || remind || this.identityMissing);
	}

	/** The status bar was clicked: offer what it's asking for. */
	private onStatusClick() {
		if (this.identityMissing && this.isConfigured) this.openSettings();
		else if (this.engine?.currentStatus().paused) this.showBrakeChoice();
		else if (this.engine?.currentStatus().heldDeletes) this.showHeldChoice();
		else if (this.recoveryKeyReminder) void this.showRecoveryKey();
	}

	/** Remind about the recovery key: set up here, but closed without confirming it was saved. */
	get recoveryKeyReminder(): boolean {
		return !this.settings.recoveryKeySaved && !this.identityMissing && (this.isConfigured || this.guestJoinUnfinished);
	}

	/** Show the recovery key of a new identity, and remember whether they confirmed saving it. */
	private async askToSaveRecoveryKey(id: Identity) {
		const saved = await new Promise<boolean>((resolve) => new RecoveryKeyModal(this.app, recoveryKey(id.seed), resolve, true).open());
		this.settings.recoveryKeySaved = saved;
		await this.saveSettings();
	}

	/** What the safety brake said, to show again from the status bar. */
	private brakeMessage = "";
	private brakeNotice: Notice | null = null;

	/** The safety brake's notice, with its two ways out. Stays until dismissed. */
	showBrakeChoice() {
		const engine = this.engine;
		if (!engine) return;
		this.brakeNotice?.hide();
		const frag = createFragment();
		frag.createDiv({
			text: `Tezca: ${this.brakeMessage || "Sync paused: many files changed or went missing on this device, so nothing was overwritten or deleted on your other devices."}`,
		});
		const actions = frag.createDiv({ cls: "tezca-notice-actions" });
		const notice = new Notice(frag, 0);
		this.brakeNotice = notice;
		notice.noticeEl.addClass("tezca-brake-notice");
		actions.createEl("button", { text: "Restore missing files" }).addEventListener("click", () => {
			notice.hide();
			this.restoreMissing();
		});
		actions.createEl("button", { text: "Apply changes…" }).addEventListener("click", () => {
			notice.hide();
			void this.forceReconcile();
		});
	}

	/** What the guard on deletes from other devices said, to show again from the status bar. */
	private heldMessage = "";
	private heldNotice: Notice | null = null;

	/** Deletes from another device are held back: the notice with its two ways out. Stays until dismissed. */
	showHeldChoice() {
		const engine = this.engine;
		if (!engine) return;
		this.heldNotice?.hide();
		const frag = createFragment();
		frag.createDiv({ text: `Tezca: ${this.heldMessage || "Many files were deleted on another device at once, so they're kept here for now."}` });
		const actions = frag.createDiv({ cls: "tezca-notice-actions" });
		const notice = new Notice(frag, 0);
		this.heldNotice = notice;
		notice.noticeEl.addClass("tezca-brake-notice");
		actions.createEl("button", { text: "Keep my copies" }).addEventListener("click", () => {
			notice.hide();
			void this.keepHeldFiles();
		});
		actions.createEl("button", { text: "Apply deletes…" }).addEventListener("click", () => {
			notice.hide();
			void this.applyHeldDeletes();
		});
	}

	/** One answer to held deletes from another device: keep this device's copies, syncing them back everywhere. */
	async keepHeldFiles() {
		const engine = this.engine;
		if (!engine) return;
		this.heldNotice?.hide();
		const n = await engine.keepHeldFiles();
		new Notice(`Tezca: kept ${n} ${n === 1 ? "file" : "files"}; ${n === 1 ? "it syncs" : "they sync"} back to your other devices.`);
	}

	/** The other answer: delete them here too, after confirming. */
	async applyHeldDeletes() {
		const engine = this.engine;
		if (!engine) return;
		const n = engine.currentStatus().heldDeletes;
		const ok = await confirm(
			this.app,
			"Apply deletes from another device?",
			`${n} ${n === 1 ? "file" : "files"} deleted on another device will be deleted on this device too (they stay in Recently deleted).`,
			"Delete",
			true,
		);
		if (!ok) return;
		this.heldNotice?.hide();
		await engine.applyHeldDeletes();
		new Notice("Tezca: deletes applied.");
	}

	/** List the files deleted elsewhere but kept here (no longer syncing), to sync them again. */
	reviewKeptFiles() {
		const engine = this.engine;
		if (!engine) return;
		new KeptFilesModal(this.app, engine, this.app.vault.configDir).open();
	}

	/** One answer to the safety brake: write back the synced files missing here. */
	restoreMissing() {
		const engine = this.engine;
		if (!engine) return;
		engine.restoreMissing();
		this.brakeNotice?.hide();
		new Notice("Tezca: restoring missing files…");
	}

	/** The other answer: apply this device's changes and deletions everywhere, after confirming. */
	async forceReconcile() {
		const engine = this.engine;
		if (!engine) return;
		const ok = await confirm(
			this.app,
			"Force full reconcile?",
			"Files missing or changed on this device will be deleted or overwritten on all your devices (deleted files stay in Recently deleted).",
			"Apply",
			true,
		);
		if (!ok) return;
		this.brakeNotice?.hide();
		await engine.forceReconcile();
		new Notice("Tezca: reconciled.");
	}

	/** Who else has the active note open (from encrypted awareness). */
	private renderPresence() {
		const el = this.presenceEl;
		if (!el) return;
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		// @ts-expect-error: `cm` is the CodeMirror 6 EditorView (undocumented but stable)
		const cm = view?.editor?.cm as EditorView | undefined;
		const people = cm ? this.editors.presence(cm) : [];
		el.empty();
		el.toggle(people.length > 0);
		if (!people.length) return;
		el.setAttr("aria-label", `Also here: ${people.map((p) => p.name).join(", ")}`);
		for (const p of people.slice(0, 5)) renderAvatar(el.createSpan(), p);
		if (people.length > 5) el.createSpan({ text: ` +${people.length - 5}` });
	}

	// ───────────── sharing ─────────────

	async shareFolder(path: string) {
		const engine = this.engine;
		if (!engine) return;
		const name = path.split("/").pop() ?? path;
		const ok = await confirm(
			this.app,
			`Share "${name}"?`,
			"This turns the folder into a shared folder that you can invite people to. Its files keep syncing to all your devices. Version history from before sharing stays with your private vault.",
			"Share folder",
		);
		if (!ok) return;
		try {
			const spaceId = await engine.shareFolder(path, name);
			new Notice(`Tezca: "${name}" is now a shared folder`);
			const open = () => {
				if (engine.shares.has(spaceId)) new ShareModal(this.app, engine, spaceId, this.installer).open();
				else window.setTimeout(open, 300);
			};
			open();
		} catch (e) {
			new Notice(`Tezca: couldn't share the folder: ${(e as Error).message}`, 10000);
		}
	}

	async joinShare(host: string, token: string, secret: string) {
		host = normalizeHost(host);
		if (!this.isConfigured) return this.joinShareAsNewGuest(host, token, secret);
		const engine = this.engine;
		if (!engine) throw new Error("Tezca isn't running. Check its settings, then open the invite link again.");
		const path = await engine.joinShare(token, secret, (n) => this.askMountPath(n), host);
		if (!path) return;
		new Notice(`Tezca: joined. The shared folder is at "${path}".`);
		void this.offerRecommendedPlugins(engine, path);
	}

	/**
	 * Someone without Tezca set up opens an invite: they join that host as a guest. Only shared
	 * folders sync; their own notes stay on this device. Their mount list lives in a profile space.
	 */
	private async joinShareAsNewGuest(host: string, token: string, secret: string) {
		const ok = await confirm(
			this.app,
			"Join a shared folder",
			`You've been invited to a shared folder on ${host}. You'll join that server as a guest: only shared folders sync, and the rest of this vault stays on this device. You can add a server of your own later.`,
			"Join",
		);
		if (!ok) return;
		// An earlier attempt on this host that stopped part way already spent the invite on its
		// identity: carry on with that one (redeeming again with the same key is allowed).
		const earlier = this.guestJoinUnfinished && this.settings.host === host ? await this.loadIdentity() : null;
		const id = earlier ?? newIdentity();
		await new ShareApi(this.api(host), id).redeemAsGuest(token);
		// The invite now belongs to this identity: keep it, and the invite, before anything else can fail.
		await this.saveIdentity(id);
		await (await this.keys()).put(this.pendingJoinKey, { host, token, k: secret } satisfies PendingJoin);
		this.settings.host = host;
		this.settings.spaceId = "";
		this.settings.hostRole = "guest";
		await this.saveSettings();
		if (!earlier) await this.askToSaveRecoveryKey(id);
		await this.finishGuestJoin();
	}

	private get pendingJoinKey() {
		return `pending-guest-join/${this.settings.deviceId}`;
	}

	private async clearPendingGuestJoin() {
		await (await this.keys()).delete(this.pendingJoinKey);
	}

	/** A guest joined a host (and has its identity) but has no profile space yet. */
	get guestJoinUnfinished(): boolean {
		return !!this.settings.host && !this.settings.spaceId && this.settings.hostRole === "guest";
	}

	private finishingGuestJoin = false;

	/**
	 * The rest of a guest join, after the invite is redeemed: find or create the profile space,
	 * start syncing and mount the shared folder. Runs again on the next start if it fails.
	 */
	private async finishGuestJoin() {
		if (this.finishingGuestJoin) return;
		this.finishingGuestJoin = true;
		try {
			const host = this.settings.host;
			const id = this.identity ?? (await this.loadIdentity());
			if (!id) return;
			const conn = new HostConnection({ host, identity: id, deviceId: this.settings.deviceId, clientVersion: this.manifest.version });
			conn.start();
			try {
				const acct = await accountSpaces(conn, id, this.settings.displayName || this.app.vault.getName());
				if (!acct.profile) throw new Error("the server has no guest profile for this account");
				await this.stopEngine();
				this.settings.spaceId = acct.profile.spaceId;
				this.settings.hostRole = acct.role ?? "guest";
				await this.saveSettings();
			} finally {
				conn.stop();
			}
			// Starting sync mounts the shared folder (mountPendingJoin).
			await this.startEngine();
			this.settingTab.display();
		} catch (e) {
			log.error("guest join failed", e);
			new Notice(`Tezca: couldn't finish joining: ${reason(e, this.settings.host)}. Tezca will try again the next time Obsidian starts, or open the invite link again.`, 10000);
		} finally {
			this.finishingGuestJoin = false;
		}
	}

	private mountingPendingJoin = false;

	/** Mount the shared folder a guest join was for, once sync runs (again on each start until it works). */
	private async mountPendingJoin(engine: SyncEngine) {
		if (this.mountingPendingJoin) return;
		this.mountingPendingJoin = true;
		try {
			const join = await (await this.keys()).get<PendingJoin>(this.pendingJoinKey);
			if (!join || this.engine !== engine) return;
			const path = await engine.joinShare(join.token, join.k, (n) => this.askMountPath(n), join.host);
			await this.clearPendingGuestJoin();
			if (!path) return;
			new Notice(`Tezca: joined. The shared folder is at "${path}".`);
			void this.offerRecommendedPlugins(engine, path);
		} catch (e) {
			log.error("joining the invited shared folder failed", e);
			// The host refused the invite for good (revoked, expired, removed since): stop retrying.
			if (e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 429) {
				await this.clearPendingGuestJoin();
				new Notice(`Tezca: couldn't join the shared folder: ${e.message}. Ask for a new invite link.`, 10000);
				return;
			}
			new Notice(`Tezca: couldn't join the shared folder: ${reason(e, this.settings.host)}. Tezca will try again the next time Obsidian starts.`, 10000);
		} finally {
			this.mountingPendingJoin = false;
		}
	}

	/** After joining: offer the shared folder's recommended plugins this device doesn't have. */
	private async offerRecommendedPlugins(engine: SyncEngine, path: string) {
		const spaceId = engine.mounts?.all().find((m) => m.path === path)?.spaceId;
		if (!spaceId) return;
		// Wait for the share to mount and its index to arrive (that's where the list is).
		for (let i = 0; i < 60 && !engine.shares.get(spaceId)?.mirror.isReady; i++) await sleep(500);
		const sh = engine.shares.get(spaceId);
		if (!sh || this.engine !== engine) return;
		const list = engine.recommendedPlugins(spaceId);
		if (!list.some((p) => this.installer.state(p.id) !== "enabled")) return;
		new InstallRecommendedModal(this.app, sh.space.meta?.name ?? path, this.installer, list).open();
	}

	private async askMountPath(shareName: string): Promise<string | null> {
		const base = safeFolderName(shareName);
		let suggestion = base;
		for (let i = 2; this.app.vault.getAbstractFileByPath(suggestion); i++) suggestion = `${base} ${i}`;
		let problem = "";
		for (;;) {
			const v = await form(
				this.app,
				`Join "${base}"`,
				`${problem ? `${problem} ` : ""}Choose the folder in your vault where this shared folder will live.`,
				[{ key: "path", name: "Folder", value: suggestion }],
				"Join",
			);
			const p = v?.path.trim().replace(/^\/+|\/+$/g, "");
			if (!p) return null;
			const why = mountPathProblem(p, this.engine?.mounts?.all() ?? []);
			if (!why) return p;
			problem = why;
			suggestion = p;
		}
	}

	// ───────────── setup flows ─────────────

	private api(host: string) {
		return new HostApi(normalizeHost(host), obsidianHttp);
	}

	async handleDeepLink(params: ObsidianProtocolData) {
		const link = parseDeepLink(params as unknown as Record<string, string>);
		if (!link) return new Notice("Tezca: that isn't a Tezca setup link, or it was cut off. Copy the whole link and try again.");
		try {
			// Nothing is contacted until the user has seen which host the link is for.
			if (!(await this.confirmLink(link.action, link.host))) return;
			if (link.action === "claim") await this.claimHost(link.host, link.code ?? "");
			else if (link.action === "join") await this.joinHost(link.host, link.token ?? "");
			else if (link.action === "share") await this.joinShare(link.host, link.token ?? "", link.k ?? "");
			else await this.acceptPairing(link.host, link.id ?? "", link.k ?? "");
		} catch (e) {
			log.error(e);
			new Notice(`Tezca: ${friendlyError(e, link.host)}`, 10000);
		}
	}

	/**
	 * Before acting on a setup link: say which host it's for and what will happen, warn about
	 * plain HTTP, and (when this vault is already connected) say what it's leaving.
	 */
	private async confirmLink(action: "claim" | "join" | "share" | "pair", host: string): Promise<boolean> {
		const where = hostName(host);
		const texts = {
			claim: ["Claim this Tezca server?", `You'll become the admin of ${where}, and this vault will sync to it. Only continue if you set up this server yourself.`, "Claim server"],
			join: [`Join ${where}?`, `You've been invited to an account on ${where}. This vault will sync to it, end-to-end encrypted.`, "Join"],
			pair: [
				"Connect to your account?",
				`This pairing link signs this vault into a Tezca account on ${where} and syncs it there. Only continue if you created the link on one of your own devices in the last few minutes. If someone sent it to you, cancel: whoever owns that account could read everything in this vault.`,
				"Continue",
			],
			share: [`Join a shared folder on ${where}?`, `You'll become a member of a shared folder on ${where}, and choose where it goes in your vault.`, "Join"],
		}[action];
		let [title, message, ok] = texts;
		if (action === "share" && !this.isConfigured) return true; // the guest flow asks, with more detail
		if (action !== "share" && this.isConfigured && !this.identityMissing)
			message += ` This vault is currently connected to ${hostName(this.settings.host)}: continuing disconnects it there (your files stay). Make sure you have that account's recovery key.`;
		if (!isSecureHost(host)) {
			message += ` Warning: ${where} doesn't use HTTPS, so anyone on the network between you could read or change what's sent, including the keys that unlock your notes.`;
			ok = `${ok} without HTTPS`;
		}
		return confirm(this.app, title, message, ok, !isSecureHost(host) && (action === "claim" || action === "pair"));
	}

	private async confirmReplace(): Promise<boolean> {
		if (!this.isConfigured || this.identityMissing) return true;
		return confirm(
			this.app,
			"Replace sync setup?",
			`This vault is connected to ${hostName(this.settings.host)}. Continuing disconnects it there and connects it to the account you're restoring. Your files stay.`,
		);
	}

	async claimHost(host: string, code: string) {
		const id = newIdentity();
		await this.api(host).claim(code, id);
		await this.finishNewIdentity(host, id, "admin");
	}

	async joinHost(host: string, token: string) {
		const existing = this.identity ?? (await this.loadIdentity());
		let id = existing;
		if (!id) id = newIdentity();
		await this.api(host).redeem(token, id);
		if (existing) {
			await this.connectSpace(normalizeHost(host), existing, "member");
		} else await this.finishNewIdentity(host, id, "member");
	}

	private async finishNewIdentity(host: string, id: Identity, role: string) {
		await this.askToSaveRecoveryKey(id);
		await this.connectSpace(normalizeHost(host), id, role);
	}

	/**
	 * Connect with `id`, let the user pick (or create) the vault space, and start syncing. A guest
	 * has no synced vaults, only a profile space listing their shared folders: that's used as is.
	 * `role` is only a fallback for a host that doesn't say which role the account has.
	 */
	async connectSpace(host: string, id: Identity, role: string, preselectSpace?: string) {
		const conn = new HostConnection({ host, identity: id, deviceId: this.settings.deviceId, clientVersion: this.manifest.version });
		conn.start();
		try {
			const acct = await accountSpaces(conn, id, this.settings.displayName || this.app.vault.getName());
			let spaceId: string;
			if (acct.guest) {
				spaceId = acct.profile!.spaceId;
			} else {
				// Always let the user see and choose the synced vault (a pairing link only suggests one).
				const fp = keyFingerprint(id.signPk);
				const choices = acct.roots
					.sort((a, b) => (a.spaceId === preselectSpace ? -1 : b.spaceId === preselectSpace ? 1 : 0))
					.map((s) => {
						const name = new SpaceSync(conn, null as never, id, s).meta?.name ?? s.spaceId;
						return {
							label: name,
							detail: s.spaceId === preselectSpace ? "The synced vault from the pairing link" : "Sync this vault with this existing synced vault",
							value: s.spaceId,
							cta: s.spaceId === preselectSpace,
						};
					});
				// Someone who joined as a guest and has since been made a member keeps their shared folders.
				if (acct.profile)
					choices.push({ label: "Shared folders only", detail: "Sync only your shared folders, as you did as a guest", value: acct.profile.spaceId, cta: acct.profile.spaceId === preselectSpace });
				choices.push({ label: `New synced vault "${this.app.vault.getName()}"`, detail: "Upload this vault as a new synced vault", value: "", cta: false });
				const picked =
					choices.length > 1
						? await choose(this.app, "Choose a synced vault", `Account ${fp} on ${hostName(host)}. Which of its synced vaults should this Obsidian vault use? (The identity key is shown in Tezca's settings on your other devices, under Advanced.)`, choices)
						: "";
				if (picked === null) return;
				spaceId = picked || (await createRootSpace(conn, id, this.app.vault.getName())).spaceId;
			}
			await this.stopEngine();
			await this.saveIdentity(id);
			await this.clearPendingGuestJoin();
			this.settings.host = host;
			this.settings.spaceId = spaceId;
			this.settings.hostRole = acct.role ?? (acct.guest ? "guest" : role);
			await this.saveSettings();
			new Notice("Tezca: connected. Syncing…");
			await this.startEngine();
			this.settingTab.display();
		} finally {
			conn.stop();
		}
	}

	async acceptPairing(host: string, pairingId: string, secret: string) {
		const payload = await this.api(host).fetchPairing(pairingId, secret);
		const id = identityFromSeed(fromB64u(payload.seed));
		if (payload.displayName && !this.settings.displayName) this.settings.displayName = payload.displayName;
		this.settings.recoveryKeySaved = true; // asked on the device that set the account up
		// The keys the pairing device trusts came sealed in the link, past the host: trust exactly
		// those for that vault (key-trust.ts), before this device first opens it.
		if (payload.spaceId && payload.keys) {
			const store = await IdbStore.open(`tezca-vault-${this.settings.deviceId}`);
			try {
				await SpaceSync.addAnchors(store, payload.spaceId, payload.keys);
			} finally {
				store.close();
			}
		}
		await this.connectSpace(normalizeHost(payload.host || host), id, "member", payload.spaceId || undefined);
	}

	async restoreFromPhrase() {
		const v = await form(
			this.app,
			"Restore with your recovery key",
			"Connect this vault with your recovery key (TZCA-…) and your server's address. A 24-word recovery phrase from an older version works too.",
			[
				{ key: "host", name: "Server URL", placeholder: "https://sync.example.com", value: this.settings.host },
				{ key: "phrase", name: "Recovery key", placeholder: "TZCA-…", multiline: true },
			],
		);
		if (!v) return;
		try {
			if (!(await this.confirmReplace())) return;
			const id = identityFromSeed(seedFromRecovery(v.phrase));
			this.settings.recoveryKeySaved = true; // they've just typed it in
			await this.connectSpace(normalizeHost(v.host), id, "member");
		} catch (e) {
			new Notice(`Tezca: ${friendlyError(e, v.host)}`, 10000);
		}
	}

	async setupFromLinkOrCode() {
		const v = await form(this.app, "Connect to a Tezca server", "Paste a setup link (claim, invite or pairing link).", [
			{ key: "link", name: "Setup link", placeholder: "obsidian://tezca?do=…", multiline: true },
		]);
		if (!v?.link) return;
		try {
			const params = linkParams(v.link);
			if (!params) throw new Error("not a setup link");
			await this.handleDeepLink(params as unknown as ObsidianProtocolData);
		} catch {
			new Notice("Tezca: that doesn't look like a Tezca setup link.");
		}
	}

	async pairDevice(newVault = false) {
		if (!this.identity || !this.isConfigured) return new Notice("Tezca: set up sync first.");
		try {
			const { link } = await this.api(this.settings.host).createPairing(this.identity, {
				seed: b64u(this.identity.seed),
				host: this.settings.host,
				spaceId: newVault ? "" : this.settings.spaceId,
				displayName: this.settings.displayName,
				...(newVault ? {} : { keys: this.engine?.root?.space.trustedFingerprints() }),
			});
			new LinkModal(
				this.app,
				newVault ? "Set up another synced vault" : "Pair another device",
				newVault
					? "Open this link in the other Obsidian vault (on any device) to connect it as a separate synced vault."
					: "Scan this QR code with your phone's camera, or open the link on the other device. It opens Obsidian and connects this vault.",
				link,
				"This link carries your identity key. It works once and expires in 15 minutes. Don't share it.",
			).open();
		} catch (e) {
			new Notice(`Tezca: could not create pairing link: ${friendlyError(e, this.settings.host)}`);
		}
	}

	async createInvite() {
		if (!this.identity || !this.isConfigured) return;
		try {
			const inv = await this.api(this.settings.host).createInvite(this.identity);
			new LinkModal(
				this.app,
				"Invite a member to this server",
				"Send this link to the person you want to invite. They'll get their own private synced vaults on this server.",
				inv.link,
				"Anyone with this link can join the server until it's used or expires.",
			).open();
		} catch (e) {
			new Notice(`Tezca: could not create invite: ${(e as Error).message}`);
		}
	}

	async showRecoveryKey() {
		const id = this.identity ?? (await this.loadIdentity());
		if (!id) return new Notice("Tezca: this device isn't set up yet, so there's no recovery key to show.");
		if (!(await confirm(this.app, "Show recovery key?", "Make sure nobody can see your screen.", "Show"))) return;
		new RecoveryKeyModal(this.app, recoveryKey(id.seed), (saved) => {
			if (!saved || this.settings.recoveryKeySaved) return;
			this.settings.recoveryKeySaved = true;
			void this.saveSettings();
			this.renderStatus();
			this.settingTab.display();
		}).open();
	}

	async disconnect() {
		if (!(await confirm(this.app, "Disconnect this vault?", "Sync stops on this device. Your files stay as they are. You can reconnect later with a pairing link or your recovery key.", "Disconnect", true))) return;
		await this.stopEngine();
		this.settings.spaceId = "";
		this.settings.host = "";
		this.identityMissing = false;
		await this.saveSettings();
		this.renderStatus();
		this.settingTab.display();
	}

	identityFingerprint(): string {
		return this.identity ? keyFingerprint(this.identity.signPk) : "";
	}
}

/** An error's friendlyError() text without its closing full stop, to go mid-sentence. */
function reason(e: unknown, host: string): string {
	return friendlyError(e, host).replace(/\.$/, "");
}

/** A host URL as people read it: "notes.example.com". */
function hostName(host: string): string {
	try {
		return new URL(host).host;
	} catch {
		return host;
	}
}

/** HTTPS, or plain HTTP only on this machine or a private network. */
function isSecureHost(host: string): boolean {
	try {
		const u = new URL(host);
		if (u.protocol === "https:") return true;
		const h = u.hostname;
		return (
			h === "localhost" ||
			h.endsWith(".local") ||
			/^127\./.test(h) ||
			/^10\./.test(h) ||
			/^192\.168\./.test(h) ||
			/^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
			/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) || // Tailscale
			h === "[::1]"
		);
	} catch {
		return false;
	}
}
