import { App, ButtonComponent, Modal, Notice, Setting } from "obsidian";
import type { SyncEngine } from "../core/engine";
import { log } from "../core/util";

/** "1 file" / "3 files". */
export function filesCount(n: number): string {
	return `${n} ${n === 1 ? "file" : "files"}`;
}

/**
 * Files deleted on another device that this device kept, and so no longer sync: list them
 * (settings files apart from notes and attachments) and sync them again, all or one by one.
 */
export class KeptFilesModal extends Modal {
	private busy = false;

	constructor(
		app: App,
		private readonly engine: SyncEngine,
		/** The vault's config folder (".obsidian"). */
		private readonly configDir: string,
	) {
		super(app);
	}

	onOpen() {
		this.setTitle("Kept after being deleted elsewhere");
		void this.render();
	}

	private async render() {
		const paths = await this.engine.keptAfterDelete();
		const el = this.contentEl;
		el.empty();
		if (!paths.length) {
			el.setText("There are no files kept after being deleted on another device.");
			return;
		}
		el.createEl("p", {
			text: `These ${filesCount(paths.length)} were deleted on another device, but this device kept its copies, so they no longer sync. Syncing a file again adds it back on your other devices too. Files you don't want can be deleted as usual.`,
		});
		const actions = el.createDiv({ cls: "modal-button-container" });
		new ButtonComponent(actions)
			.setButtonText(paths.length === 1 ? "Sync it again" : `Sync all ${paths.length} again`)
			.setCta()
			.onClick(() => void this.resume(paths));

		const inConfig = (p: string) => p.startsWith(this.configDir + "/");
		const groups: [string, string, string[]][] = [
			["Settings", `Obsidian settings, plugins, themes and snippets in ${this.configDir}. They apply after reloading Obsidian on your other devices.`, paths.filter(inConfig)],
			["Notes and attachments", "", paths.filter((p) => !inConfig(p))],
		];
		for (const [name, desc, list] of groups) {
			if (!list.length) continue;
			const head = new Setting(el).setHeading().setName(`${name} (${list.length})`);
			if (desc) head.setDesc(desc);
			if (list.length > 1 && list.length < paths.length) head.addButton((b) => b.setButtonText("Sync these again").onClick(() => void this.resume(list)));
			for (const p of list.slice(0, 500))
				new Setting(el)
					.setName(inConfig(p) ? p.slice(this.configDir.length + 1) : p)
					.addButton((b) => b.setButtonText("Sync again").onClick(() => void this.resume([p])));
			if (list.length > 500) el.createEl("p", { text: `…and ${list.length - 500} more.` });
		}
	}

	private async resume(paths: string[]) {
		if (this.busy) return;
		this.busy = true;
		try {
			const n = await this.engine.resumeLocalOnly(paths);
			new Notice(`Tezca: syncing ${filesCount(n)} again.`);
		} catch (e) {
			log.error("couldn't sync kept files again", e);
			new Notice(`Tezca: couldn't sync them again: ${e instanceof Error ? e.message : String(e)}`);
		} finally {
			this.busy = false;
		}
		await this.render();
	}

	onClose() {
		this.contentEl.empty();
	}
}
