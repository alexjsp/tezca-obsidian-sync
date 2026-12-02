// The IndexedDB store survives the browser closing its connection.
import { describe, expect, it } from "vitest";
import { IdbStore } from "../src/core/store";

type Internals = { db: Promise<IDBDatabase & { close(): void }> };

describe("IdbStore", () => {
	it("reopens after the connection is closed under it", async () => {
		const store = await IdbStore.open(`t-closed-${Math.random()}`);
		await store.put("k", "v1");
		// What the browser does after a backing store error, without a terminated event.
		(await (store as unknown as Internals).db).close();
		expect(await store.get("k")).toBe("v1");
		await store.put("k", "v2");
		expect(await store.get("k")).toBe("v2");
		store.close();
	});

	it("gives way when the database is deleted elsewhere, then keeps working", async () => {
		const name = `t-deleted-${Math.random()}`;
		const store = await IdbStore.open(name);
		await store.put("k", "v1");
		await new Promise<void>((resolve, reject) => {
			const req = indexedDB.deleteDatabase(name);
			req.onsuccess = () => resolve();
			req.onerror = () => reject(req.error);
			req.onblocked = () => reject(new Error("blocked"));
		});
		await store.put("k", "v2");
		expect(await store.get("k")).toBe("v2");
		store.close();
	});

	it("stays closed once closed", async () => {
		const store = await IdbStore.open(`t-done-${Math.random()}`);
		store.close();
		await expect(store.get("k")).rejects.toThrow();
	});
});
