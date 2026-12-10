// What the status bar and settings say about sync.
import { describe, expect, it } from "vitest";
import type { EngineStatus } from "../src/core/engine";
import { statusBarText, statusLabel } from "../src/obsidian/status";

const status = (s: Partial<EngineStatus>): EngineStatus => ({ conn: "online", ready: true, busy: false, unsent: 0, paused: false, heldDeletes: 0, ...s });

describe("statusLabel", () => {
	it("says synced, syncing or connecting", () => {
		expect(statusLabel(status({}))).toEqual(["Synced", "ok"]);
		expect(statusLabel(status({ busy: true }))).toEqual(["Syncing…", "busy"]);
		expect(statusLabel(status({ conn: "connecting" }))).toEqual(["Connecting…", "busy"]);
		expect(statusLabel(null)).toEqual(["Stopped", "off"]);
	});

	it("says how many changes are waiting while offline", () => {
		expect(statusLabel(status({ conn: "offline" }))).toEqual(["Offline", "off"]);
		expect(statusLabel(status({ conn: "offline", unsent: 1 }))).toEqual(["Offline · 1 change waiting", "off"]);
		expect(statusLabel(status({ conn: "offline", unsent: 12 }))).toEqual(["Offline · 12 changes waiting", "off"]);
	});

	it("says paused when the safety brake held changes back, online or not", () => {
		expect(statusLabel(status({ paused: true }))).toEqual(["Paused", "paused"]);
		expect(statusLabel(status({ paused: true, conn: "offline", unsent: 3 }))).toEqual(["Paused", "paused"]);
		expect(statusLabel(status({ heldDeletes: 12 }))).toEqual(["Paused", "paused"]);
	});

	it("puts access problems first", () => {
		expect(statusLabel(status({ conn: "unauthorized", paused: true }))).toEqual(["Access denied", "err"]);
		expect(statusLabel(status({ conn: "update-required" }))).toEqual(["Update required", "err"]);
	});
});

describe("statusBarText", () => {
	it("prefixes Tezca and lowercases the label", () => {
		expect(statusBarText("Offline · 2 changes waiting")).toBe("Tezca: offline · 2 changes waiting");
		expect(statusBarText("Paused")).toBe("Tezca: paused");
	});
});
