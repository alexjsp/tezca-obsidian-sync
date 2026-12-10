import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { limits } from "../src/core/doc-sync";
import { applyTextDiff, pieceBytes, threeWayMerge } from "../src/core/text-diff";

describe("applyTextDiff on text larger than one push", () => {
	const was = limits.maxUpdateBytes;
	afterEach(() => {
		limits.maxUpdateBytes = was;
	});

	/** The updates `change` makes to `doc`, one per transaction. */
	function updatesOf(doc: Y.Doc, change: () => void): Uint8Array[] {
		const out: Uint8Array[] = [];
		const on = (u: Uint8Array) => out.push(u);
		doc.on("update", on);
		change();
		doc.off("update", on);
		return out;
	}

	it("goes in as several transactions, each update well within a push", () => {
		limits.maxUpdateBytes = 64 * 1024;
		const d = new Y.Doc();
		const t = d.getText("t");
		const big = "the quick brown fox – ünïcödé – 漢字 – 😀\n".repeat(20_000);
		const updates = updatesOf(d, () => applyTextDiff(t, big, "disk"));
		expect(t.toString()).toBe(big);
		expect(updates.length).toBeGreaterThan(10);
		for (const u of updates) expect(u.length).toBeLessThanOrEqual(pieceBytes() + 256);
		// Applied elsewhere in order, the pieces make the same text.
		const other = new Y.Doc();
		for (const u of updates) Y.applyUpdate(other, u);
		expect(other.getText("t").toString()).toBe(big);
	});

	it("never cuts a surrogate pair in two", () => {
		limits.maxUpdateBytes = 4 * 1024;
		const d = new Y.Doc();
		const t = d.getText("t");
		// Pairs at either parity from a piece boundary.
		const big = "a" + "😀".repeat(5_000) + "bb" + "😀".repeat(5_000);
		const updates = updatesOf(d, () => applyTextDiff(t, big));
		expect(updates.length).toBeGreaterThan(1);
		const other = new Y.Doc();
		for (const u of updates) Y.applyUpdate(other, u);
		expect(other.getText("t").toString()).toBe(big);
	});

	it("splits a large change in the middle of existing text, deletions included", () => {
		limits.maxUpdateBytes = 16 * 1024;
		const d = new Y.Doc();
		const t = d.getText("t");
		t.insert(0, "start\n" + "old ".repeat(200) + "\nend");
		const next = "start\n" + "new text ".repeat(4_000) + "\nend";
		const other = new Y.Doc();
		Y.applyUpdate(other, Y.encodeStateAsUpdate(d));
		const updates = updatesOf(d, () => applyTextDiff(t, next));
		expect(updates.length).toBeGreaterThan(1);
		for (const u of updates) Y.applyUpdate(other, u);
		expect(other.getText("t").toString()).toBe(next);
	});

	it("stays one change inside a transaction already open", () => {
		limits.maxUpdateBytes = 4 * 1024;
		const d = new Y.Doc();
		const t = d.getText("t");
		const updates = updatesOf(d, () => d.transact(() => applyTextDiff(t, "x".repeat(50_000))));
		expect(updates).toHaveLength(1);
		expect(t.toString()).toBe("x".repeat(50_000));
	});
});

describe("applyTextDiff", () => {
	it("produces the target text", () => {
		const d = new Y.Doc();
		const t = d.getText("t");
		t.insert(0, "hello world");
		applyTextDiff(t, "hello brave new world!");
		expect(t.toString()).toBe("hello brave new world!");
	});
	it("handles surrogate pairs without corrupting them", () => {
		const d = new Y.Doc();
		const t = d.getText("t");
		t.insert(0, "a😀b");
		applyTextDiff(t, "a😁b");
		expect(t.toString()).toBe("a😁b");
		applyTextDiff(t, "😁😀");
		expect(t.toString()).toBe("😁😀");
	});
	it("merges concurrently with remote edits (CRDT semantics preserved)", () => {
		const a = new Y.Doc();
		const b = new Y.Doc();
		a.getText("t").insert(0, "line one\nline two\n");
		Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
		applyTextDiff(a.getText("t"), "line ONE\nline two\n");
		applyTextDiff(b.getText("t"), "line one\nline two\nline three\n");
		Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
		Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
		expect(a.getText("t").toString()).toBe("line ONE\nline two\nline three\n");
		expect(b.getText("t").toString()).toBe(a.getText("t").toString());
	});
});

describe("threeWayMerge", () => {
	it("applies disjoint edits from both sides", () => {
		const base = "# Title\n\nalpha\n\nbeta\n\ngamma\n";
		const local = "# Title\n\nalpha (edited locally)\n\nbeta\n\ngamma\n";
		const current = "# Title\n\nalpha\n\nbeta\n\ngamma\n\ndelta from remote\n";
		const r = threeWayMerge(base, local, current);
		expect(r.clean).toBe(true);
		expect(r.text).toBe("# Title\n\nalpha (edited locally)\n\nbeta\n\ngamma\n\ndelta from remote\n");
	});
	it("short-circuits trivial cases", () => {
		expect(threeWayMerge("a", "b", "a")).toEqual({ text: "b", clean: true });
		expect(threeWayMerge("a", "a", "c")).toEqual({ text: "c", clean: true });
	});
});
