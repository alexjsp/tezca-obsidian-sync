import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { IndexModel, canonicalPath } from "../src/core/index-model";

describe("index path lookups", () => {
	it("ownerOf and liveAt agree with resolvePaths as entries are created, moved and deleted", () => {
		const doc = new Y.Doc();
		const idx = new IndexModel(doc);
		let seed = 7;
		const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
		const names = ["a.md", "A.md", "b.md", "d", "d/c.md", "e"];
		const ids: string[] = [];
		const check = () => {
			const { byPath } = idx.resolvePaths();
			for (const p of [...names, ...[...byPath.values()].map((e) => e.path)]) {
				expect(idx.ownerOf(p)?.id).toBe(byPath.get(canonicalPath(p))?.id);
				const live = idx.live().filter((e) => canonicalPath(e.path) === canonicalPath(p)).map((e) => e.id).sort();
				expect(idx.liveAt(p).map((e) => e.id).sort()).toEqual(live);
			}
			expect(idx.hasCollisions()).toBe(byPath.size > 0 && idx.resolvePaths().renames.length > 0);
		};
		for (let step = 0; step < 120; step++) {
			const op = rnd(4);
			if (op === 0 || !ids.length) {
				const id = `id${rnd(1e6).toString().padStart(6, "0")}`;
				const p = names[rnd(names.length)];
				idx.create(id, p, p.endsWith(".md") ? "md" : "folder");
				ids.push(id);
			} else if (op === 1) idx.setPath(ids[rnd(ids.length)], names[rnd(names.length)]);
			else if (op === 2) idx.tombstone(ids[rnd(ids.length)]);
			else idx.revive(ids[rnd(ids.length)], names[rnd(names.length)]);
			check();
		}
		// Changes arriving from another replica update the lookups too.
		const other = new Y.Doc();
		Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
		new IndexModel(other).create("zzzzzzzz", "new.md", "md");
		Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
		expect(idx.ownerOf("new.md")?.id).toBe("zzzzzzzz");
		check();
	});
});
