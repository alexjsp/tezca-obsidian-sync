// @vitest-environment happy-dom
// Drives a real CodeMirror EditorView through EditorBindings against a running engine.
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DocSync } from "../src/core/doc-sync";
import { SpaceSync } from "../src/core/space";
import { MemoryVault } from "../src/core/vault";
import { textOf } from "../src/core/mirror";
import { limits } from "../src/core/doc-sync";
import { EditorBindings } from "../src/obsidian/editor";
import { editorInfoField, setFile } from "./obsidian-stub";
import { eventually, setupHost, startClient } from "./helpers";

type Client = Awaited<ReturnType<typeof startClient>>;
let clients: Client[] = [];
const views: EditorView[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	views.splice(0).forEach((v) => v.destroy());
	await Promise.all(clients.map((c) => c.engine.stop()));
	clients = [];
});

/** EditorBindings whose refresh() stops after `limit` calls, so a refresh loop fails the test instead of hanging it. */
function boundedBindings(engine: Client["engine"], limit = 50) {
	const mgr = new EditorBindings(() => engine, () => ({ name: "Test", color: "#8a5cf5" }));
	const counter = { calls: 0 };
	const orig = mgr.refresh.bind(mgr);
	mgr.refresh = (v: EditorView) => (++counter.calls > limit ? Promise.resolve() : orig(v));
	return { mgr, counter };
}

function openView(mgr: EditorBindings, path: string | null, text: string) {
	const view = new EditorView({ doc: text, extensions: [editorInfoField, mgr.extension()], parent: document.body });
	if (path) view.dispatch({ effects: setFile.of(path) });
	views.push(view);
	return view;
}

describe("editor bindings", () => {
	it("binds once when a note is opened by several triggers at once", async () => {
		const { host, id, spaceId } = await setupHost();
		const vault = new MemoryVault();
		vault.files.set("a.md", "hello");
		const a = await startClient(host, id, spaceId, "A", vault);
		clients.push(a);

		const { mgr, counter } = boundedBindings(a.engine);
		// Constructor microtask + the path-change update + the workspace's file-open rebind all fire together.
		const view = openView(mgr, "a.md", "hello");
		mgr.rebindViews([view]);
		mgr.rebindViews([view]);

		await eventually(() => mgr.isBound("a.md"), 5000, "editor bound");
		expect(counter.calls).toBeLessThan(10);

		// The binding is live: typing reaches the Y.Text.
		view.dispatch({ changes: { from: 5, insert: " world" } });
		const docId = a.engine.mirror!.docIdFor("a.md")!;
		const doc = await a.engine.space!.acquireSynced(docId, 3000);
		expect(textOf(doc).toString()).toBe("hello world");
		a.engine.space!.release(docId);
	});

	it("rebinds when the open file switches", async () => {
		const { host, id, spaceId } = await setupHost();
		const vault = new MemoryVault();
		vault.files.set("a.md", "aaa");
		vault.files.set("b.md", "bbb");
		const a = await startClient(host, id, spaceId, "A", vault);
		clients.push(a);

		const { mgr, counter } = boundedBindings(a.engine);
		const view = openView(mgr, "a.md", "aaa");
		await eventually(() => mgr.isBound("a.md"), 5000, "bound to a");
		// Switch file mid-bind as well as after, with a duplicate rebind racing it.
		view.dispatch({ changes: { from: 0, to: 3, insert: "bbb" }, effects: setFile.of("b.md") });
		mgr.rebindViews([view]);
		await eventually(() => mgr.isBound("b.md") && !mgr.isBound("a.md"), 5000, "bound to b");
		expect(counter.calls).toBeLessThan(10);
	});

	// Regression: Obsidian points a view at the new file before loading its text, so for a moment
	// the view shows note A's text under note B's path. Binding then must not push A's text into B.
	it("never merges the previous note's text into a newly opened note", async () => {
		const { host, id, spaceId } = await setupHost();
		const vault = new MemoryVault();
		vault.files.set("a.md", "Sarah wedding notes");
		vault.files.set("b.md", "Hello from the phone");
		const a = await startClient(host, id, spaceId, "A", vault);
		clients.push(a);

		const { mgr } = boundedBindings(a.engine);
		const extensions = [editorInfoField, mgr.extension()];
		const view = openView(mgr, "a.md", "Sarah wedding notes");
		await eventually(() => mgr.isBound("a.md"), 5000, "bound to a");

		// 1. The file switches but the text is still a.md's; workspace file-open fires a rebind.
		view.dispatch({ effects: setFile.of("b.md") });
		mgr.rebindViews([view]);
		await new Promise((r) => setTimeout(r, 300));
		// 2. Obsidian finishes loading b.md and replaces the editor state (as MarkdownView.setViewData does).
		view.setState(
			EditorState.create({ doc: "Hello from the phone", extensions: [...extensions.slice(1), editorInfoField.init(() => ({ file: { path: "b.md" } }))] }),
		);
		await eventually(() => mgr.isBound("b.md"), 8000, "bound to b");
		await a.engine.mirror!.idle();

		const text = async (p: string) => {
			const docId = a.engine.mirror!.docIdFor(p)!;
			const doc = await a.engine.space!.acquireSynced(docId, 3000);
			try {
				return textOf(doc).toString();
			} finally {
				a.engine.space!.release(docId);
			}
		};
		expect(await text("b.md")).toBe("Hello from the phone");
		expect(await text("a.md")).toBe("Sarah wedding notes");
		expect(vault.files.get("b.md")).toBe("Hello from the phone");
		expect(vault.files.get("a.md")).toBe("Sarah wedding notes");
		expect(view.state.doc.toString()).toBe("Hello from the phone");
	});

	// A local file at the path of a note from another device, before that note's text has synced:
	// binding would replace the editor's text with the (not yet synced) CRDT text, and Obsidian would
	// then save that over the local file, with no conflict copy.
	it("doesn't bind over a local file that differs from a note not synced yet", async () => {
		const { host, id, spaceId } = await setupHost();
		const va = new MemoryVault();
		va.files.set("n.md", "remote text");
		const a = await startClient(host, id, spaceId, "A", va);
		clients.push(a);
		const docId = a.engine.mirror!.docIdFor("n.md")!;
		// On B, that note's doc hasn't finished syncing.
		let held = true;
		const synced = Object.getOwnPropertyDescriptor(DocSync.prototype, "isSynced")!.get!;
		vi.spyOn(DocSync.prototype, "isSynced", "get").mockImplementation(function (this: DocSync) {
			return held && this.docId === docId && this.ctx !== a.engine.space ? false : synced.call(this);
		});
		const acquireSynced = SpaceSync.prototype.acquireSynced;
		vi.spyOn(SpaceSync.prototype, "acquireSynced").mockImplementation(function (this: SpaceSync, d: string, t?: number) {
			return held && d === docId && this !== a.engine.space ? this.acquire(d) : acquireSynced.call(this, d, t);
		});
		const vb = new MemoryVault();
		vb.files.set("n.md", "local text");
		const b = await startClient(host, id, spaceId, "B", vb);
		clients.push(b);
		expect(b.engine.mirror!.docIdFor("n.md")).toBe(docId);

		const { mgr } = boundedBindings(b.engine);
		const view = openView(mgr, "n.md", "local text");
		await new Promise((r) => setTimeout(r, 1500));
		expect(mgr.isBound("n.md")).toBe(false);
		expect(view.state.doc.toString()).toBe("local text");
		expect(vb.files.get("n.md")).toBe("local text");

		// Once synced, the local file is kept as a conflict copy and the note's text takes the path.
		held = false;
		await eventually(() => vb.files.get("n.md") === "remote text", 8000, "synced text on disk");
		expect([...vb.files.values()]).toContain("local text");
	});

	it("a bind that fails lets go of the note", async () => {
		const { host, id, spaceId } = await setupHost();
		const vault = new MemoryVault();
		vault.files.set("a.md", "hello");
		const a = await startClient(host, id, spaceId, "A", vault);
		clients.push(a);
		const docId = a.engine.mirror!.docIdFor("a.md")!;
		const prepare = vi.spyOn(a.engine.mirror!, "prepareEditor").mockRejectedValueOnce(new Error("disk full"));
		const { mgr } = boundedBindings(a.engine);
		openView(mgr, "a.md", "hello");
		await eventually(() => prepare.mock.calls.length > 0, 5000, "bind attempted");
		await new Promise((r) => setTimeout(r, 50));
		expect(mgr.isBound("a.md")).toBe(false);
		const slots = (a.engine.space as unknown as { slots: Map<string, { refs: number }> }).slots;
		expect(slots.get(docId)?.refs ?? 0).toBe(0);
	});

	it("binds after the editor catches up with text typed before the bind", async () => {
		const { host, id, spaceId } = await setupHost();
		const vault = new MemoryVault();
		vault.files.set("n.md", "");
		const a = await startClient(host, id, spaceId, "A", vault);
		clients.push(a);
		const { mgr } = boundedBindings(a.engine);
		// The user typed before the bind; Obsidian's autosave lands on disk a moment later.
		const view = openView(mgr, "n.md", "typed early");
		setTimeout(() => void vault.userWrite("n.md", "typed early"), 400);
		await eventually(() => mgr.isBound("n.md"), 8000, "bound to n");
		await a.engine.mirror!.idle();
		const docId = a.engine.mirror!.docIdFor("n.md")!;
		const doc = await a.engine.space!.acquireSynced(docId, 3000);
		expect(textOf(doc).toString()).toBe("typed early");
		a.engine.space!.release(docId);
		expect(view.state.doc.toString()).toBe("typed early");
	});
});

describe("notes with Windows (CRLF) line breaks", () => {
	const docText = async (c: Client, p: string) => {
		const docId = c.engine.mirror!.docIdFor(p)!;
		const doc = await c.engine.space!.acquireSynced(docId, 3000);
		try {
			return textOf(doc).toString();
		} finally {
			c.engine.space!.release(docId);
		}
	};

	it("typing lands where it was typed, and the file keeps its line breaks", async () => {
		const { host, id, spaceId } = await setupHost();
		const vault = new MemoryVault();
		vault.files.set("a.md", "l1\r\nl2\r\nl3\r\nEND");
		const a = await startClient(host, id, spaceId, "A", vault);
		clients.push(a);
		// The CRDT holds "\n" only, like the editor.
		expect(await docText(a, "a.md")).toBe("l1\nl2\nl3\nEND");
		const { mgr } = boundedBindings(a.engine);
		const view = openView(mgr, "a.md", "l1\nl2\nl3\nEND");
		await eventually(() => mgr.isBound("a.md"), 5000, "bound");
		view.dispatch({ changes: { from: view.state.doc.length, insert: "!" } });
		expect(await docText(a, "a.md")).toBe("l1\nl2\nl3\nEND!");
		// Sync rewriting the file (here: after the editor closes) keeps its "\r\n" line breaks.
		mgr.unbindAll();
		await eventually(() => vault.files.get("a.md") === "l1\r\nl2\r\nl3\r\nEND!", 8000, "file written back");
	});

	it("a doc that already holds CRLF (from an older version) is normalised before the editor binds", async () => {
		const { host, id, spaceId } = await setupHost();
		const vault = new MemoryVault();
		vault.files.set("a.md", "l1\nl2\nEND");
		const a = await startClient(host, id, spaceId, "A", vault);
		clients.push(a);
		const docId = a.engine.mirror!.docIdFor("a.md")!;
		const doc = await a.engine.space!.acquireSynced(docId, 3000);
		try {
			// What 0.4.x imported from a CRLF file.
			const t = textOf(doc);
			t.doc!.transact(() => {
				t.delete(0, t.length);
				t.insert(0, "l1\r\nl2\r\nEND");
			});
			vault.files.set("a.md", "l1\r\nl2\r\nEND");
			const { mgr } = boundedBindings(a.engine);
			const view = openView(mgr, "a.md", "l1\nl2\nEND");
			await eventually(() => mgr.isBound("a.md"), 5000, "bound");
			view.dispatch({ changes: { from: view.state.doc.length, insert: "!" } });
			expect(t.toString()).toBe("l1\nl2\nEND!");
		} finally {
			a.engine.space!.release(docId);
		}
	});

	it("a remote edit to a CRLF note keeps the file's line breaks", async () => {
		const { host, id, spaceId } = await setupHost();
		const va = new MemoryVault();
		va.files.set("a.md", "one\r\ntwo\r\n");
		const a = await startClient(host, id, spaceId, "A", va);
		clients.push(a);
		const b = await startClient(host, id, spaceId, "B", new MemoryVault());
		clients.push(b);
		await eventually(() => b.vault.files.get("a.md") === "one\ntwo\n", 8000, "B has the note");
		await b.vault.userWrite("a.md", "one\ntwo\nthree\n");
		await eventually(() => va.files.get("a.md") === "one\r\ntwo\r\nthree\r\n", 8000, "A has the edit, CRLF kept");
		await va.userWrite("a.md", "zero\r\none\r\ntwo\r\nthree\r\n");
		await eventually(() => b.vault.files.get("a.md") === "zero\none\ntwo\nthree\n", 8000, "B has A's edit");
		expect(await docText(a, "a.md")).toBe("zero\none\ntwo\nthree\n");
	});
});

describe("changes the host refuses", () => {
	it("an open note whose change the host refused shows everyone's version again, and typing in it syncs", async () => {
		const was = limits.maxUpdateBytes;
		limits.maxUpdateBytes = 16 * 1024;
		try {
			const { host, id, spaceId } = await setupHost();
			host.maxUpdateBytes = limits.maxUpdateBytes;
			const va = new MemoryVault();
			va.files.set("a.md", "hello");
			let mgr: EditorBindings | null = null;
			const a = await startClient(host, id, spaceId, "A", va, undefined, (p) => mgr?.isBound(p) ?? false);
			clients.push(a);
			const b = await startClient(host, id, spaceId, "B", new MemoryVault());
			clients.push(b);
			await eventually(() => b.vault.files.get("a.md") === "hello", 8000, "B has the note");
			mgr = boundedBindings(a.engine).mgr;
			a.engine.docReplaced.on((doc) => mgr!.rebindDoc(doc));
			const view = openView(mgr, "a.md", "hello");
			await eventually(() => mgr!.isBound("a.md"), 5000, "bound");

			// A paste too large for the host.
			const paste = "x".repeat(40 * 1024);
			view.dispatch({ changes: { from: 5, insert: paste } });
			await eventually(() => view.state.doc.toString() === "hello" && mgr!.isBound("a.md"), 8000, "editor shows the synced text, bound again");
			const copy = [...va.files.keys()].find((p) => p.includes("(conflict"));
			expect(va.files.get(copy!)).toBe("hello" + paste);

			view.dispatch({ changes: { from: 5, insert: " world" } });
			await eventually(() => b.vault.files.get("a.md") === "hello world", 8000, "B has the edit typed after");
		} finally {
			limits.maxUpdateBytes = was;
		}
	});
});
