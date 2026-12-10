// Black or white text on someone's colour.
import { describe, expect, it } from "vitest";
import { contrastRatio, luminance, textColorOn } from "../src/obsidian/contrast";

describe("textColorOn", () => {
	it("uses black on light colours and white on dark ones", () => {
		expect(textColorOn("#ffffff")).toBe("#000000");
		expect(textColorOn("#ffeb3b")).toBe("#000000");
		expect(textColorOn("#000000")).toBe("#ffffff");
		expect(textColorOn("#1a237e")).toBe("#ffffff");
	});

	it("reads short and alpha forms, in either case", () => {
		expect(textColorOn("#FFF")).toBe("#000000");
		expect(textColorOn("#0008")).toBe("#ffffff");
		expect(textColorOn("#FFFFFF80")).toBe("#000000");
	});

	it("picks whichever has the higher contrast, either side of the crossover", () => {
		// Black and white give the same contrast at luminance ≈ 0.179.
		expect(textColorOn("#757575")).toBe("#ffffff"); // L ≈ 0.178
		expect(textColorOn("#777777")).toBe("#000000"); // L ≈ 0.184
	});

	it("falls back to white for something that isn't a hex colour", () => {
		expect(textColorOn("var(--text-faint)")).toBe("#ffffff");
		expect(textColorOn("red")).toBe("#ffffff");
	});

	it("gives every profile colour at least 3:1 contrast", () => {
		// PROFILE_COLORS (profile-modal.ts imports Obsidian's UI classes, which tests don't have).
		for (const c of ["#e8590c", "#1c7ed6", "#2f9e44", "#ae3ec9", "#f08c00", "#0c8599", "#e03131", "#5c7cfa"]) {
			const l = luminance(c)!;
			expect(contrastRatio(l, textColorOn(c) === "#000000" ? 0 : 1)).toBeGreaterThanOrEqual(3);
		}
	});
});

describe("luminance", () => {
	it("is 0 for black, 1 for white and null for anything else", () => {
		expect(luminance("#000")).toBe(0);
		expect(luminance("#fff")).toBeCloseTo(1);
		expect(luminance("rgb(0,0,0)")).toBeNull();
	});
});
