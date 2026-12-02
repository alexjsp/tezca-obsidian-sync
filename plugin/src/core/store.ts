// Local persistence. IndexedDB in Obsidian (desktop + mobile), in-memory for tests/simulator.
import { openDB, type IDBPDatabase } from "idb";
import { log } from "./util";

export interface DocRecord {
	/** Full Yjs state (encodeStateAsUpdate) */
	state: Uint8Array;
	/** Highest server seq integrated into `state` (decimal string, u64). */
	lastSeq: string;
	/** Local Yjs updates not yet acknowledged by the server. */
	pending: Uint8Array[];
	/** Newest key epoch of any update integrated (updates under older epochs are refused after it). */
	maxEpoch?: number;
}

export interface LocalStore {
	getDoc(key: string): Promise<DocRecord | undefined>;
	putDoc(key: string, rec: DocRecord): Promise<void>;
	deleteDoc(key: string): Promise<void>;
	listDocKeys(prefix: string): Promise<string[]>;
	get<T>(key: string): Promise<T | undefined>;
	put<T>(key: string, value: T): Promise<void>;
	delete(key: string): Promise<void>;
	close(): void;
}

export class MemoryStore implements LocalStore {
	docs = new Map<string, DocRecord>();
	kv = new Map<string, unknown>();
	async getDoc(key: string) {
		const r = this.docs.get(key);
		return r ? structuredClone(r) : undefined;
	}
	async putDoc(key: string, rec: DocRecord) {
		this.docs.set(key, structuredClone(rec));
	}
	async deleteDoc(key: string) {
		this.docs.delete(key);
	}
	async listDocKeys(prefix: string) {
		return [...this.docs.keys()].filter((k) => k.startsWith(prefix));
	}
	async get<T>(key: string) {
		const v = this.kv.get(key);
		return v === undefined ? undefined : (structuredClone(v) as T);
	}
	async put<T>(key: string, value: T) {
		this.kv.set(key, structuredClone(value));
	}
	async delete(key: string) {
		this.kv.delete(key);
	}
	close() {}
}

/**
 * IndexedDB, reopened when the browser closes the connection under us (it does after a backing
 * store error, or when the database is deleted or upgraded elsewhere): without that, every read
 * and write fails with "The database connection is closing" until Obsidian restarts.
 */
export class IdbStore implements LocalStore {
	private db: Promise<IDBPDatabase>;
	private closed = false;

	private constructor(
		private readonly name: string,
		db: IDBPDatabase,
	) {
		this.db = Promise.resolve(db);
	}

	private static connect(name: string, onLost: () => void): Promise<IDBPDatabase> {
		return openDB(name, 1, {
			upgrade(db) {
				db.createObjectStore("docs");
				db.createObjectStore("kv");
			},
			// Another connection wants to delete or upgrade it: let it.
			blocking(_cur, _next, ev) {
				(ev.target as IDBDatabase).close();
				onLost();
			},
			terminated: onLost,
		});
	}

	static async open(name: string): Promise<IdbStore> {
		let store: IdbStore | undefined;
		const db = await IdbStore.connect(name, () => store?.lost());
		store = new IdbStore(name, db);
		return store;
	}

	/** The connection is gone: open a new one for the next operations. */
	private lost(dead?: IDBPDatabase) {
		if (this.closed) return;
		log.warn(`local database ${this.name} was closed by the browser; reopening`);
		dead?.close();
		const next = IdbStore.connect(this.name, () => this.lost());
		this.db = next;
		// If reopening fails, the next operation tries again.
		next.catch(() => {
			if (this.db === next) this.db = IdbStore.connect(this.name, () => this.lost());
		});
	}

	private async run<T>(op: (db: IDBPDatabase) => Promise<T>): Promise<T> {
		const db = await this.db;
		try {
			return await op(db);
		} catch (err) {
			if (this.closed || (err as Error)?.name !== "InvalidStateError") throw err;
			// Closed without a terminated event: reopen (unless another call already did) and retry once.
			if ((await this.db.catch(() => null)) === db) this.lost(db);
			return op(await this.db);
		}
	}

	getDoc(key: string) {
		return this.run((db) => db.get("docs", key) as Promise<DocRecord | undefined>);
	}
	async putDoc(key: string, rec: DocRecord) {
		await this.run((db) => db.put("docs", rec, key));
	}
	async deleteDoc(key: string) {
		await this.run((db) => db.delete("docs", key));
	}
	async listDocKeys(prefix: string) {
		const range = IDBKeyRange.bound(prefix, prefix + "\uffff");
		return (await this.run((db) => db.getAllKeys("docs", range))) as string[];
	}
	get<T>(key: string) {
		return this.run((db) => db.get("kv", key) as Promise<T | undefined>);
	}
	async put<T>(key: string, value: T) {
		await this.run((db) => db.put("kv", value, key));
	}
	async delete(key: string) {
		await this.run((db) => db.delete("kv", key));
	}
	close() {
		this.closed = true;
		void this.db.then((db) => db.close()).catch(() => undefined);
	}
}
