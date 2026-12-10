// Text diffing helpers: apply a full-text change to a Y.Text as minimal ops, and three-way merge.
import diff from "fast-diff";
import DiffMatchPatch from "diff-match-patch";
import type * as Y from "yjs";
import { SEAL_OVERHEAD } from "./crypto";
import { limits } from "./doc-sync";

/** Line endings as CodeMirror (and the CRDT) hold them: "\r\n" and lone "\r" become "\n". */
export function normalizeEol(s: string): string {
	return s.includes("\r") ? s.replace(/\r\n?/g, "\n") : s;
}

/**
 * How many bytes of change one transaction applying disk text may hold: a quarter of what a push
 * may carry, so each transaction's update fits in one push with room to spare.
 */
export function pieceBytes(): number {
	return Math.floor((limits.maxUpdateBytes - SEAL_OVERHEAD) / 4);
}

/** What an op adds to an update besides its text (ids, origins, lengths): a generous guess. */
const OP_BYTES = 32;

/** UTF-8 length of `s` (what it takes in an update). */
function utf8Length(s: string): number {
	let n = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 0x80) n += 1;
		else if (c < 0x800) n += 2;
		else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
			n += 4; // a surrogate pair
			i++;
		} else n += 3;
	}
	return n;
}

/**
 * Where to cut `s` so the piece from `from` takes at most `bytes` in UTF-8 (at least one character,
 * never between the halves of a surrogate pair).
 */
function cutAt(s: string, from: number, bytes: number): number {
	let n = 0;
	let i = from;
	while (i < s.length) {
		const c = s.charCodeAt(i);
		const pair = c >= 0xd800 && c <= 0xdbff && i + 1 < s.length;
		const w = c < 0x80 ? 1 : c < 0x800 ? 2 : pair ? 4 : 3;
		if (n + w > bytes && i > from) break;
		n += w;
		i += pair ? 2 : 1;
	}
	return i;
}

/**
 * Mutate `ytext` so its content becomes `next`, using minimal insert/delete ops.
 *
 * The ops go in as several transactions when they add up to more than one push can carry (a big
 * note imported or pasted on disk becomes its doc's content in pieces), so each one's update fits
 * (see pieceBytes). Inside a transaction already open on the doc they can't be split.
 */
export function applyTextDiff(ytext: Y.Text, next: string, origin?: unknown): boolean {
	const cur = ytext.toString();
	if (cur === next) return false;
	const budget = pieceBytes();
	// Each step's cost in bytes, and the op; grouped into transactions of up to `budget` bytes.
	const steps: { cost: number; run: () => void }[] = [];
	let idx = 0;
	for (const [op, text] of diff(cur, next)) {
		const at = idx;
		if (op === diff.EQUAL) idx += text.length;
		else if (op === diff.DELETE) steps.push({ cost: OP_BYTES, run: () => ytext.delete(at, text.length) });
		else {
			for (let from = 0; from < text.length; ) {
				const to = cutAt(text, from, budget - OP_BYTES);
				const piece = text.slice(from, to);
				const pos = at + from;
				steps.push({ cost: OP_BYTES + utf8Length(piece), run: () => ytext.insert(pos, piece) });
				from = to;
			}
			idx += text.length;
		}
	}
	const doc = ytext.doc;
	if (!doc) {
		for (const s of steps) s.run();
		return true;
	}
	// Already in a transaction (e.g. a canvas card's text, changed with the rest of its canvas).
	if (doc._transaction) {
		for (const s of steps) s.run();
		return true;
	}
	let group: (() => void)[] = [];
	let size = 0;
	const flush = () => {
		const runs = group;
		if (runs.length) doc.transact(() => runs.forEach((r) => r()), origin);
		group = [];
		size = 0;
	};
	for (const s of steps) {
		if (group.length && size + s.cost > budget) flush();
		group.push(s.run);
		size += s.cost;
	}
	flush();
	return true;
}

export interface MergeResult {
	text: string;
	/** false if some of `local`'s changes could not be placed cleanly. */
	clean: boolean;
}

/**
 * Three-way merge: apply the changes base→local onto `current`.
 * Used when disk (local) and CRDT (current) both diverged from the last synced baseline.
 */
export function threeWayMerge(base: string, local: string, current: string): MergeResult {
	if (local === current) return { text: current, clean: true };
	if (base === current) return { text: local, clean: true };
	if (base === local) return { text: current, clean: true };
	const dmp = new DiffMatchPatch();
	dmp.Match_Threshold = 0.25;
	dmp.Patch_DeleteThreshold = 0.25;
	const patches = dmp.patch_make(base, local);
	const [text, results] = dmp.patch_apply(patches, current) as [string, boolean[]];
	return { text, clean: results.every(Boolean) };
}

/** How much of `base` survives in `next`: 1 = all of it (whatever was added), 0 = none. */
export function retained(base: string, next: string): number {
	if (!base.length) return next.length ? 0 : 1;
	const dmp = new DiffMatchPatch();
	let kept = 0;
	for (const [op, text] of dmp.diff_main(base, next)) if (op === 0) kept += text.length;
	return kept / base.length;
}
