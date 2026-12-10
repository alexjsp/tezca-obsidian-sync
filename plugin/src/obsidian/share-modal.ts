// Shared-folder management: members and roles, invites, leaving.
import { App, Modal, Notice, Setting } from "obsidian";
import { ROLE_NAMES, type SyncEngine } from "../core/engine";
import { keyFingerprint } from "../core/crypto";
import { hostRoleName, normalizeHost, type ShareInviteInfo, type ShareRole } from "../core/setup";
import { SpaceRole } from "../proto/tezca/v1/sync_pb";
import { LinkModal, confirm } from "./modals";
import type { PluginInstaller } from "./plugin-installer";
import { ChooseRecommendedModal, InstallRecommendedModal } from "./recommended-plugins";
import { renderAvatar } from "./avatar";

/** "an owner", "an editor", "a viewer". */
const withArticle = (role: string | null) => (role === "owner" || role === "editor" ? `an ${role}` : "a viewer");

export class ShareModal extends Modal {
	private off: (() => void) | null = null;

	constructor(
		app: App,
		private readonly engine: SyncEngine,
		private readonly spaceId: string,
		private readonly installer: PluginInstaller,
	) {
		super(app);
	}

	onOpen() {
		this.off = this.engine.sharesChanged.on(() => void this.render());
		void this.render();
	}

	onClose() {
		this.off?.();
		this.contentEl.empty();
	}

	private async render() {
		const { contentEl } = this;
		const sh = this.engine.shares.get(this.spaceId);
		if (!sh) {
			contentEl.empty();
			contentEl.setText("This shared folder isn't mounted on this device any more.");
			return;
		}
		const name = sh.space.meta?.name ?? sh.mount;
		this.setTitle(`Shared folder: ${name}`);
		const myRole = this.engine.roleIn(this.spaceId);
		const isOwner = myRole === "owner";
		contentEl.empty();
		contentEl.createEl("p", {
			cls: "setting-item-description",
			text: `Mounted at "${sh.mount}". You are ${withArticle(myRole)}. Everything in it is end-to-end encrypted; the server can't read it.`,
		});

		contentEl.createEl("h4", { text: "Members" });
		for (const m of this.engine.members(this.spaceId)) {
			const key = keyFingerprint(m.signPk);
			const label = `${m.name ?? `Member ${key}`}${m.isMe ? " (you)" : ""}`;
			// Names come from each member's profile in the shared folder; viewers can't write there.
			const unnamed = m.role === SpaceRole.VIEWER ? "View-only members' names aren't shown" : "Hasn't opened the shared folder yet";
			const s = new Setting(contentEl).setName(label).setDesc(m.name ? `Key ${key}` : `${unnamed} · key ${key}`);
			renderAvatar(s.nameEl.createSpan({ prepend: true } as never), { name: m.name ?? "?", color: m.color ?? "var(--text-faint)", avatar: m.avatar });
			if (isOwner && !m.isMe) {
				const current = ROLE_NAMES[m.role] ?? "editor";
				s.addDropdown((d) =>
					d
						.addOptions({ owner: "Owner", editor: "Editor", viewer: "Viewer" })
						.setValue(current)
						.onChange(async (v) => {
							// Editor and viewer changes are instant; making someone an owner hands them a lot.
							if (v === "owner") {
								const ok = await confirm(
									this.app,
									`Make ${label} an owner?`,
									"Owners can change roles, remove people (including you) and rotate the folder's key.",
									"Make owner",
								);
								if (!ok) {
									d.setValue(current);
									return;
								}
							}
							try {
								await this.engine.setRole(this.spaceId, m.signPk, v as ShareRole);
								new Notice(`${label} is now ${withArticle(v)}`);
							} catch (e) {
								new Notice(`Couldn't change the role: ${(e as Error).message}`);
								void this.render();
							}
						}),
				);
				s.addExtraButton((b) =>
					b
						.setIcon("user-minus")
						.setTooltip("Remove from this shared folder")
						.onClick(async () => {
							const ok = await confirm(
								this.app,
								`Remove ${label}?`,
								"They keep the copy they already have, but can't see any new changes. The folder's key is replaced so they can't read anything written from now on.",
								"Remove",
								true,
							);
							if (!ok) return;
							try {
								await this.engine.removeMember(this.spaceId, m.signPk);
								new Notice(`${label} was removed`);
							} catch (e) {
								new Notice(`Couldn't remove: ${(e as Error).message}`);
							}
						}),
				);
			} else {
				const role = ROLE_NAMES[m.role];
				if (role) s.controlEl.createSpan({ cls: `tezca-role tezca-role-${role}`, text: role[0].toUpperCase() + role.slice(1) });
			}
		}

		if (isOwner) {
			contentEl.createEl("h4", { text: "Invite someone" });
			contentEl.createEl("p", {
				cls: "setting-item-description",
				text: "Invites are single-use links that expire after 7 days. People without an account here join as guests: only this folder syncs for them.",
			});
			// The server refuses share invites from guests (people without an account on it).
			if (this.isGuestOn(sh.host))
				contentEl.createEl("p", {
					cls: "tezca-settings-note",
					text: `Guests can't create invite links. Ask someone with an account on ${serverName(sh.host)} to invite people.`,
				});
			else
				new Setting(contentEl)
					.setName("Create an invite link")
					.addButton((b) => b.setButtonText("Can edit").setCta().onClick(() => void this.invite("editor")))
					.addButton((b) => b.setButtonText("View only").onClick(() => void this.invite("viewer")));
			const list = contentEl.createDiv();
			void this.renderInvites(list);
		}

		contentEl.createEl("h4", { text: "Recommended plugins" });
		const recommended = this.engine.recommendedPlugins(this.spaceId);
		const missing = recommended.filter((r) => this.installer.state(r.id) !== "enabled");
		new Setting(contentEl)
			.setName(recommended.length ? recommended.map((r) => r.name).join(", ") : "None yet")
			.setDesc(
				recommended.length
					? missing.length
						? `People who join are offered these. You're missing ${missing.length}.`
						: "People who join are offered these. You have them all."
					: "Community plugins this folder's notes need, offered to people when they join.",
			)
			.then((s) => {
				if (missing.length)
					s.addButton((b) => b.setButtonText(this.installer.canInstall ? "Install…" : "View…").onClick(() => new InstallRecommendedModal(this.app, name, this.installer, recommended).open()));
				if (this.engine.roleIn(this.spaceId) !== "viewer")
					s.addButton((b) =>
						b.setButtonText("Choose…").onClick(() =>
							new ChooseRecommendedModal(this.app, name, this.installer, recommended, (list) => {
								try {
									this.engine.setRecommendedPlugins(this.spaceId, list);
									void this.render();
								} catch (e) {
									new Notice(`Couldn't save: ${(e as Error).message}`);
								}
							}).open(),
						),
					);
			});

		contentEl.createEl("h4", { text: "Leave" });
		new Setting(contentEl)
			.setName("Leave this shared folder")
			.setDesc("Stops syncing it on all your devices. The files stay in your vault as private files.")
			.addButton((b) =>
				b
					.setButtonText("Leave")
					.setWarning()
					.onClick(async () => {
						if (!(await confirm(this.app, `Leave "${name}"?`, "The files stay in your vault as private files. You'd need a new invite to rejoin.", "Leave", true))) return;
						try {
							await this.engine.leaveShare(this.spaceId);
							new Notice(`You left "${name}"`);
							this.close();
						} catch (e) {
							new Notice(`Couldn't leave: ${(e as Error).message}`);
						}
					}),
			);
	}

	/** Is this account a guest on the server the shared folder lives on? */
	private isGuestOn(host: string): boolean {
		const auth = this.engine.hosts.get(normalizeHost(host))?.conn.authInfo;
		if (auth) return hostRoleName(auth.role) === "guest";
		return host === this.engine.primary.host && this.engine.isProfile;
	}

	private async invite(role: "editor" | "viewer") {
		try {
			const link = await this.engine.createInvite(this.spaceId, role);
			new LinkModal(
				this.app,
				`Invite to "${this.engine.shares.get(this.spaceId)?.space.meta?.name ?? "shared folder"}"`,
				`Send this link to the person you're inviting (${role === "editor" ? "they can edit" : "view only"}). It works once and expires in 7 days.`,
				link,
				"Anyone with this link can join until it's used. Send it privately.",
			).open();
			void this.render();
		} catch (e) {
			new Notice(`Couldn't create an invite: ${(e as Error).message}`);
		}
	}

	private async renderInvites(el: HTMLElement) {
		let invites: ShareInviteInfo[] = [];
		try {
			invites = await this.engine.shareApi.listInvites(this.spaceId);
		} catch {
			return;
		}
		const pending = invites.filter((i) => !i.redeemed_by && i.expires_at * 1000 > Date.now());
		for (const i of pending) {
			new Setting(el)
				.setName(`Pending invite (${i.role === "editor" ? "can edit" : "view only"})`)
				.setDesc(`Expires ${new Date(i.expires_at * 1000).toLocaleString()}`)
				.addButton((b) =>
					b.setButtonText("Revoke").onClick(async () => {
						try {
							await this.engine.shareApi.revokeInvite(this.spaceId, i.token);
							void this.render();
						} catch (e) {
							new Notice(`Couldn't revoke: ${(e as Error).message}`);
						}
					}),
				);
		}
	}
}

/** A server URL as people read it: "notes.example.com". */
function serverName(host: string): string {
	try {
		return new URL(host).host;
	} catch {
		return host;
	}
}
