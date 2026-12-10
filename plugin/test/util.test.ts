import { describe, expect, it } from "vitest";
import { Semaphore } from "../src/core/util";

describe("Semaphore", () => {
	it("runs light tasks side by side, a heavy one alone, in the order they came", async () => {
		const sem = new Semaphore(4);
		let running = 0;
		const log: string[] = [];
		const task = (name: string, weight: number) =>
			sem.run(async () => {
				running++;
				log.push(`${name} with ${running}`);
				await new Promise((r) => setTimeout(r, 10));
				running--;
			}, weight);
		await Promise.all([task("a", 1), task("b", 1), task("big", 4), task("c", 1), task("d", 1), task("huge", 99)]);
		expect(log).toEqual(["a with 1", "b with 2", "big with 1", "c with 1", "d with 2", "huge with 1"]);
	});
});
