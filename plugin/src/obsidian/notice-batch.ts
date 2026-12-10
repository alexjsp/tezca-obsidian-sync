// Sync notices that arrive in a burst (a first sync, a reconnect) are shown as one summary instead
// of a stack of them: conflicts together, errors together, and other notices only with ones saying
// the same thing about other files (MirrorNotice.batch). Nothing is dropped: every notice is in
// its summary.
import type { MirrorNotice } from "../core/mirror";

/** Notices of one batch this close together share a summary. */
export const BATCH_WINDOW_MS = 2000;
/** How many messages a summary lists before "and N more". */
export const SUMMARY_LINES = 3;

/** A summary on screen. `update` shows the batch as it now is; false if it's gone (expired or dismissed). */
export interface NoticeView {
	update(items: readonly MirrorNotice[]): boolean;
}

/** Which notices may share a summary: all conflicts, all errors, and otherwise notices with the same batch key (or exact repeats). */
export function batchKey(n: MirrorNotice): string {
	if (n.kind === "conflict" || n.kind === "error") return n.kind;
	return n.batch ? `${n.kind}\0batch\0${n.batch.key}` : `${n.kind}\0message\0${n.message}`;
}

export class NoticeBatcher {
	private readonly open = new Map<string, { items: MirrorNotice[]; last: number; view: NoticeView }>();

	constructor(
		private readonly show: (items: readonly MirrorNotice[]) => NoticeView,
		private readonly windowMs = BATCH_WINDOW_MS,
		private readonly now: () => number = Date.now,
	) {}

	add(n: MirrorNotice): void {
		const t = this.now();
		const key = batchKey(n);
		const b = this.open.get(key);
		if (b && t - b.last <= this.windowMs) {
			b.items.push(n);
			b.last = t;
			// Its notice was closed meanwhile: show the whole batch again rather than lose the new one.
			if (!b.view.update(b.items)) b.view = this.show(b.items);
			return;
		}
		const items = [n];
		this.open.set(key, { items, last: t, view: this.show(items) });
	}
}

export interface NoticeSummary {
	/** The notice's text, starting "Tezca: ". */
	text: string;
	/** Messages listed under the text (the first few). */
	lines: string[];
	/** Messages not listed. */
	more: number;
	/** What clicking the notice does: open a conflict copy, list the whole batch, or nothing. */
	action: { file: string } | "list" | null;
}

/** The conflict copy a conflict notice is about (its last path). */
export function conflictCopy(n: MirrorNotice): string | null {
	return n.kind === "conflict" && n.paths && n.paths.length > 1 ? n.paths[n.paths.length - 1] : null;
}

/** Each distinct message of a batch, in order. */
export function distinctMessages(items: readonly MirrorNotice[]): string[] {
	return [...new Set(items.map((n) => n.message))];
}

export function summarize(items: readonly MirrorNotice[]): NoticeSummary {
	const messages = distinctMessages(items);
	if (messages.length === 1) {
		const copy = items.length === 1 ? conflictCopy(items[0]) : null;
		return { text: `Tezca: ${messages[0]}`, lines: [], more: 0, action: copy ? { file: copy } : null };
	}
	const kind = items[0].kind;
	if (kind === "conflict")
		return { text: `Tezca: ${items.length} conflicts. Kept your versions as conflict copies.`, lines: [], more: 0, action: "list" };
	if (kind === "error") {
		// The same file can fail more than once (each retry): count files, not notices.
		const files = items.every((n) => n.paths?.length) ? new Set(items.map((n) => n.paths![0])).size : 0;
		const text = files ? `Tezca: couldn't sync ${files} ${files === 1 ? "file" : "files"}:` : `Tezca: ${messages.length} sync errors:`;
		return { text, lines: messages.slice(0, SUMMARY_LINES), more: Math.max(0, messages.length - SUMMARY_LINES), action: "list" };
	}
	// Other notices share a summary only when they say the same thing about different files (batchKey).
	const text = items[0].batch?.summary(messages.length) ?? `${messages.length} updates about your files.`;
	return { text: `Tezca: ${text}`, lines: [], more: 0, action: "list" };
}
