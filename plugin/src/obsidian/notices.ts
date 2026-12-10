// Sync notices on screen: one per batch (notice-batch.ts), clickable to open what they're about.
import { App, Modal, Notice, Platform, TFile } from "obsidian";
import type { MirrorNotice } from "../core/mirror";
import { conflictCopy, distinctMessages, summarize, type NoticeView } from "./notice-batch";

const DURATION_MS = 8000;

/** Open a vault file in the editor, if it's (still) there. */
export function openFile(app: App, path: string): boolean {
	const f = app.vault.getAbstractFileByPath(path);
	if (!(f instanceof TFile)) return false;
	void app.workspace.getLeaf(false).openFile(f);
	return true;
}

/** Show a batch of same-kind notices as one notice. */
export function showBatch(app: App, first: readonly MirrorNotice[]): NoticeView {
	let items = first;
	const notice = new Notice(render(items), DURATION_MS);
	notice.noticeEl.addClass("tezca-notice");
	notice.noticeEl.addEventListener("click", () => {
		const { action } = summarize(items);
		if (action === "list") new NoticeListModal(app, [...items]).open();
		else if (action) openFile(app, action.file);
	});
	return {
		update(next) {
			if (!notice.noticeEl.isConnected) return false;
			items = next;
			notice.setMessage(render(items));
			return true;
		},
	};
}

function render(items: readonly MirrorNotice[]): DocumentFragment {
	const s = summarize(items);
	const frag = createFragment();
	frag.createDiv({ text: s.text });
	if (s.lines.length) {
		const ul = frag.createEl("ul", { cls: "tezca-notice-list" });
		for (const l of s.lines) ul.createEl("li", { text: l });
		if (s.more) ul.createEl("li", { text: `and ${s.more} more` });
	}
	const verb = Platform.isMobile ? "Tap" : "Click";
	if (s.action === "list") frag.createDiv({ cls: "tezca-notice-hint", text: items[0].kind === "conflict" ? `${verb} to see them.` : `${verb} to see them all.` });
	else if (s.action) frag.createDiv({ cls: "tezca-notice-hint", text: `${verb} to open it.` });
	return frag;
}

/** Everything in a batch: the conflict copies (each opens), or each message. */
export class NoticeListModal extends Modal {
	constructor(
		app: App,
		private readonly items: MirrorNotice[],
	) {
		super(app);
	}

	onOpen() {
		const { contentEl } = this;
		const conflicts = this.items[0]?.kind === "conflict";
		this.setTitle(conflicts ? "Conflict copies" : "Sync messages");
		if (conflicts) {
			contentEl.createEl("p", {
				cls: "setting-item-description",
				text: "These notes changed here and elsewhere in ways that couldn't be merged. Your versions were kept as copies next to them. Open one to compare it and keep what you need.",
			});
			const ul = contentEl.createEl("ul", { cls: "tezca-notice-modal-list" });
			for (const n of this.items) {
				const copy = conflictCopy(n);
				if (!copy) continue;
				const a = ul.createEl("li").createEl("a", { text: copy, href: "#" });
				a.addEventListener("click", (e) => {
					e.preventDefault();
					if (openFile(this.app, copy)) this.close();
					else new Notice(`Tezca: "${copy}" isn't in the vault any more.`);
				});
			}
			return;
		}
		const ul = contentEl.createEl("ul", { cls: "tezca-notice-modal-list" });
		for (const m of distinctMessages(this.items)) ul.createEl("li", { text: m });
	}

	onClose() {
		this.contentEl.empty();
	}
}
