// Bursts of sync notices become one summary per kind.
import { describe, expect, it } from "vitest";
import type { MirrorNotice } from "../src/core/mirror";
import { NoticeBatcher, summarize, type NoticeView } from "../src/obsidian/notice-batch";

const conflict = (p: string): MirrorNotice => ({ kind: "conflict", message: `Edited here and elsewhere: kept your version as "${p} (conflict)"`, paths: [p, `${p} (conflict)`] });
const error = (p: string, why = "offline"): MirrorNotice => ({ kind: "error", message: `Couldn't sync "${p}" (${why}).`, paths: [p] });
const movedOut = (p: string): MirrorNotice => ({
	kind: "preserved",
	message: `Moved "${p}" out of the shared folder "Y": it's now private.`,
	paths: [p],
	batch: { key: "out of Y", summary: (n) => `moved ${n} files out of the shared folder "Y": they're private now.` },
});

/** A batcher whose notices are recorded, with a clock the test moves. */
function setup() {
	let t = 0;
	const shown: { items: MirrorNotice[]; open: boolean }[] = [];
	const b = new NoticeBatcher(
		(items): NoticeView => {
			const s = { items: [...items], open: true };
			shown.push(s);
			return {
				update(next) {
					if (!s.open) return false;
					s.items = [...next];
					return true;
				},
			};
		},
		2000,
		() => t,
	);
	return { b, shown, at: (ms: number) => (t = ms) };
}

describe("NoticeBatcher", () => {
	it("shows the first notice straight away and folds the rest of a burst into it", () => {
		const { b, shown, at } = setup();
		b.add(conflict("a.md"));
		expect(shown).toHaveLength(1);
		at(1500);
		b.add(conflict("b.md"));
		at(3000);
		b.add(conflict("c.md")); // 1.5 s after the last one: still the same burst
		expect(shown).toHaveLength(1);
		expect(shown[0].items.map((n) => n.paths![0])).toEqual(["a.md", "b.md", "c.md"]);
	});

	it("starts a new notice after a quiet spell", () => {
		const { b, shown, at } = setup();
		b.add(conflict("a.md"));
		at(2001);
		b.add(conflict("b.md"));
		expect(shown.map((s) => s.items.length)).toEqual([1, 1]);
	});

	it("keeps kinds apart", () => {
		const { b, shown } = setup();
		b.add(conflict("a.md"));
		b.add(error("b.md"));
		b.add(conflict("c.md"));
		expect(shown.map((s) => s.items.map((n) => n.kind))).toEqual([["conflict", "conflict"], ["error"]]);
	});

	it("shows other notices on their own unless they say the same thing about other files", () => {
		const { b, shown } = setup();
		b.add(movedOut("a.md"));
		b.add({ kind: "preserved", message: '"x.md" was deleted on another device but had local changes, so it was kept.', paths: ["x.md"] });
		b.add(movedOut("b.md"));
		b.add({ kind: "preserved", message: "The shared folder was removed." });
		b.add({ kind: "preserved", message: "The shared folder was removed." });
		b.add({ ...movedOut("c.md"), batch: { key: "elsewhere", summary: (n) => `${n} elsewhere` } });
		expect(shown.map((s) => s.items.map((n) => n.paths?.[0] ?? n.message))).toEqual([
			["a.md", "b.md"],
			["x.md"],
			["The shared folder was removed.", "The shared folder was removed."],
			["c.md"],
		]);
	});

	it("shows the whole batch again if its notice was closed mid-burst, so nothing is lost", () => {
		const { b, shown, at } = setup();
		b.add(error("a.md"));
		shown[0].open = false;
		at(500);
		b.add(error("b.md"));
		expect(shown).toHaveLength(2);
		expect(shown[1].items.map((n) => n.paths![0])).toEqual(["a.md", "b.md"]);
	});
});

describe("summarize", () => {
	it("keeps a lone notice's own message, and a lone conflict opens its copy", () => {
		expect(summarize([conflict("a.md")])).toEqual({
			text: 'Tezca: Edited here and elsewhere: kept your version as "a.md (conflict)"',
			lines: [],
			more: 0,
			action: { file: "a.md (conflict)" },
		});
		expect(summarize([error("a.md")])).toMatchObject({ text: 'Tezca: Couldn\'t sync "a.md" (offline).', action: null });
	});

	it("counts conflicts and lists them on click", () => {
		const s = summarize(["a", "b", "c"].map((p) => conflict(`${p}.md`)));
		expect(s).toEqual({ text: "Tezca: 3 conflicts. Kept your versions as conflict copies.", lines: [], more: 0, action: "list" });
	});

	it("counts the files errors are about, listing the first few messages", () => {
		const items = ["a", "b", "c", "d", "e"].map((p) => error(`${p}.md`));
		items.push(error("a.md")); // a retry failing again
		const s = summarize(items);
		expect(s.text).toBe("Tezca: couldn't sync 5 files:");
		expect(s.lines).toEqual(['Couldn\'t sync "a.md" (offline).', 'Couldn\'t sync "b.md" (offline).', 'Couldn\'t sync "c.md" (offline).']);
		expect(s.more).toBe(2);
		expect(s.action).toBe("list");
	});

	it("treats a repeat of the same message as one", () => {
		expect(summarize([error("a.md"), error("a.md")]).text).toBe('Tezca: Couldn\'t sync "a.md" (offline).');
	});

	it("names errors without a file as errors", () => {
		const s = summarize([error("a.md"), { kind: "error", message: "Couldn't open the shared folder \"X\": gone" }]);
		expect(s.text).toBe("Tezca: 2 sync errors:");
	});

	it("sums up notices saying the same thing with their own summary, listing them on click", () => {
		expect(summarize([movedOut("a.md")]).text).toBe('Tezca: Moved "a.md" out of the shared folder "Y": it\'s now private.');
		expect(summarize([movedOut("a.md"), movedOut("b.md"), movedOut("a.md"), movedOut("c.md")])).toEqual({
			text: 'Tezca: moved 3 files out of the shared folder "Y": they\'re private now.',
			lines: [],
			more: 0,
			action: "list",
		});
	});
});
