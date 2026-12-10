import { App, ButtonComponent, Modal, Notice, Setting, setIcon } from "obsidian";
import qrcode from "qrcode-generator";

/**
 * Copy text to the clipboard from a UI element. Writes through Electron's clipboard on desktop
 * (navigator.clipboard refuses when the document isn't focused, e.g. a dialog in the Settings
 * window copying via the main window), else the element's own window, else select-and-copy.
 */
export async function copyText(text: string, from: HTMLElement): Promise<boolean> {
	try {
		const electron = (window as unknown as { require?: (m: string) => { clipboard?: { writeText(t: string): void } } }).require?.("electron");
		if (electron?.clipboard) {
			electron.clipboard.writeText(text);
			return true;
		}
	} catch {
		/* not desktop */
	}
	const win = (from as HTMLElement & { win?: Window }).win ?? window;
	try {
		await win.navigator.clipboard.writeText(text);
		return true;
	} catch {
		/* fall through */
	}
	const doc = from.ownerDocument;
	const ta = doc.createElement("textarea");
	ta.value = text;
	ta.style.position = "fixed";
	ta.style.opacity = "0";
	doc.body.appendChild(ta);
	ta.select();
	const ok = doc.execCommand("copy");
	ta.remove();
	return ok;
}

export function qrSvg(text: string, cell = 4): string {
	const qr = qrcode(0, "M");
	qr.addData(text);
	qr.make();
	return qr.createSvgTag({ cellSize: cell, margin: 2, scalable: true });
}

/** Shows a link as a QR code + copy button. */
export class LinkModal extends Modal {
	constructor(
		app: App,
		private readonly title: string,
		private readonly description: string,
		private readonly link: string,
		private readonly warning?: string,
	) {
		super(app);
	}
	onOpen() {
		const { contentEl } = this;
		this.setTitle(this.title);
		contentEl.createEl("p", { text: this.description });
		const qr = contentEl.createDiv({ cls: "tezca-qr", attr: { role: "img", "aria-label": "QR code for the link" } });
		// qrcode-generator output is a self-contained SVG built from our own link text.
		qr.innerHTML = qrSvg(this.link);
		const code = contentEl.createEl("textarea", { cls: "tezca-link", text: this.link, attr: { "aria-label": "Link" } });
		code.readOnly = true;
		code.rows = 3;
		if (this.warning) contentEl.createEl("p", { cls: "tezca-warning", text: this.warning });
		new Setting(contentEl).addButton((b) =>
			b
				.setButtonText("Copy link")
				.setCta()
				.onClick(async () => {
					new Notice((await copyText(this.link, this.contentEl)) ? "Link copied" : "Couldn't copy: select the link and copy it");
				}),
		);
	}
	onClose() {
		this.contentEl.empty();
	}
}

/**
 * Displays the recovery key; Done needs "I have saved my recovery key". `onDone` says whether they
 * confirmed. At first setup (`firstTime`), closing without confirming asks first.
 */
export class RecoveryKeyModal extends Modal {
	private saved = false;
	private leaving = false;

	constructor(
		app: App,
		private readonly key: string,
		private readonly onDone: (saved: boolean) => void = () => undefined,
		private readonly firstTime = false,
	) {
		super(app);
	}
	onOpen() {
		const { contentEl } = this;
		this.setTitle("Your recovery key");
		contentEl.createEl("p", {
			text: "Everything you sync is end-to-end encrypted. This key is the only way back in if you lose all of your devices. Save it in your password manager, or write it down and keep it somewhere safe. Tezca can't recover it for you.",
		});
		// Three groups per line; copying always gives the single-line key.
		const groups = this.key.split("-");
		const box = contentEl.createDiv({ cls: "tezca-recovery-key", attr: { role: "group", "aria-label": `Recovery key ${groups.join(", ")}` } });
		for (let i = 0; i < groups.length; i += 3) box.createDiv({ text: groups.slice(i, i + 3).join("-") + (i + 3 < groups.length ? "-" : "") });
		const copy = contentEl.createEl("button", { cls: "tezca-copy-phrase" });
		const icon = copy.createSpan({ cls: "tezca-copy-icon" });
		setIcon(icon, "copy");
		const label = copy.createSpan({ text: "Copy recovery key" });
		copy.onclick = async () => {
			if (await copyText(this.key, contentEl)) {
				setIcon(icon, "check");
				label.setText("Copied. Paste it somewhere safe, then clear your clipboard.");
				copy.addClass("is-copied");
			} else new Notice("Couldn't copy. Select the key and copy it instead.");
		};
		let done: ButtonComponent | null = null;
		new Setting(contentEl).setName("I have saved my recovery key").addToggle((t) =>
			t.onChange((v) => {
				this.saved = v;
				done?.setDisabled(!v);
			}),
		);
		new Setting(contentEl).addButton((b) => {
			done = b;
			b.setButtonText("Done")
				.setCta()
				.setDisabled(true)
				.onClick(() => this.close());
		});
	}
	close() {
		if (!this.firstTime || this.saved || this.leaving) return super.close();
		// Escape or ✕ before confirming: make sure they mean it.
		void confirm(
			this.app,
			"Close without saving your recovery key?",
			"Without it, you can't get back in if you lose all of your devices. Setup carries on, and Tezca reminds you in its settings until you've saved it.",
			"Close anyway",
			true,
		).then((ok) => {
			if (!ok) return;
			this.leaving = true;
			super.close();
		});
	}
	onClose() {
		this.contentEl.empty();
		this.onDone(this.saved);
	}
}

/** Generic single-choice picker. */
export class ChoiceModal<T> extends Modal {
	private chosen = false;
	constructor(
		app: App,
		private readonly title: string,
		private readonly description: string,
		private readonly choices: { label: string; detail?: string; value: T; cta?: boolean }[],
		private readonly resolve: (v: T | null) => void,
	) {
		super(app);
	}
	onOpen() {
		this.setTitle(this.title);
		this.contentEl.createEl("p", { text: this.description });
		for (const c of this.choices) {
			new Setting(this.contentEl)
				.setName(c.label)
				.setDesc(c.detail ?? "")
				.addButton((b) => {
					b.setButtonText("Choose").onClick(() => {
						this.chosen = true;
						this.close();
						this.resolve(c.value);
					});
					if (c.cta) b.setCta();
				});
		}
	}
	onClose() {
		this.contentEl.empty();
		if (!this.chosen) this.resolve(null);
	}
}

export function choose<T>(app: App, title: string, description: string, choices: { label: string; detail?: string; value: T; cta?: boolean }[]): Promise<T | null> {
	return new Promise((r) => new ChoiceModal(app, title, description, choices, r).open());
}

/** Text prompt with one or more fields. */
export class FormModal extends Modal {
	private submitted = false;
	private values: Record<string, string> = {};
	constructor(
		app: App,
		private readonly title: string,
		private readonly description: string,
		private readonly fields: { key: string; name: string; desc?: string; placeholder?: string; value?: string; multiline?: boolean }[],
		private readonly submitText: string,
		private readonly resolve: (v: Record<string, string> | null) => void,
	) {
		super(app);
	}
	onOpen() {
		this.setTitle(this.title);
		if (this.description) this.contentEl.createEl("p", { text: this.description });
		for (const f of this.fields) {
			this.values[f.key] = f.value ?? "";
			const s = new Setting(this.contentEl).setName(f.name).setDesc(f.desc ?? "");
			if (f.multiline)
				s.addTextArea((t) => {
					t.setPlaceholder(f.placeholder ?? "").setValue(f.value ?? "").onChange((v) => (this.values[f.key] = v));
					t.inputEl.rows = 4;
				});
			else
				s.addText((t) => {
					t.setPlaceholder(f.placeholder ?? "").setValue(f.value ?? "").onChange((v) => (this.values[f.key] = v));
					// Enter in a single-line field submits the form.
					t.inputEl.addEventListener("keydown", (e) => {
						if (e.key !== "Enter" || e.isComposing) return;
						e.preventDefault();
						this.submit();
					});
				});
		}
		new Setting(this.contentEl).addButton((b) => b.setButtonText(this.submitText).setCta().onClick(() => this.submit()));
	}
	private submit() {
		this.submitted = true;
		this.close();
		this.resolve(this.values);
	}
	onClose() {
		this.contentEl.empty();
		if (!this.submitted) this.resolve(null);
	}
}

export function form(
	app: App,
	title: string,
	description: string,
	fields: { key: string; name: string; desc?: string; placeholder?: string; value?: string; multiline?: boolean }[],
	submitText = "Continue",
): Promise<Record<string, string> | null> {
	return new Promise((r) => new FormModal(app, title, description, fields, submitText, r).open());
}

/** A yes/no question: [Cancel] [ok]. `danger` marks the ok button as destructive. */
export class ConfirmModal extends Modal {
	private confirmed = false;
	constructor(
		app: App,
		private readonly title: string,
		private readonly message: string,
		private readonly ok: string,
		private readonly danger: boolean,
		private readonly resolve: (ok: boolean) => void,
	) {
		super(app);
	}
	onOpen() {
		this.setTitle(this.title);
		this.contentEl.createEl("p", { text: this.message });
		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((b) => {
				b.setButtonText(this.ok).onClick(() => {
					this.confirmed = true;
					this.close();
				});
				b.buttonEl.addClass("tezca-confirm-ok");
				if (this.danger) b.setWarning();
				else b.setCta();
			});
	}
	onClose() {
		this.contentEl.empty();
		this.resolve(this.confirmed);
	}
}

export function confirm(app: App, title: string, message: string, ok = "Continue", danger = false): Promise<boolean> {
	return new Promise((r) => new ConfirmModal(app, title, message, ok, danger, r).open());
}
