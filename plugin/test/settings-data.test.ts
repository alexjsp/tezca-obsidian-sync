// Reading the plugin's saved settings, including ones saved by older versions.
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, settingsFrom } from "../src/settings-data";

describe("settingsFrom", () => {
	it("gives the defaults for a new device", () => {
		expect(settingsFrom(null)).toEqual(DEFAULT_SETTINGS);
	});

	it("counts a device set up before the recovery key question as having saved it", () => {
		const s = settingsFrom({ host: "https://notes.example.com", spaceId: "s1", deviceId: "d1" });
		expect(s.recoveryKeySaved).toBe(true);
		expect(s.host).toBe("https://notes.example.com");
	});

	it("keeps the reminder for someone who closed the recovery key without confirming", () => {
		expect(settingsFrom({ host: "https://h", spaceId: "s1", recoveryKeySaved: false }).recoveryKeySaved).toBe(false);
		expect(settingsFrom({ recoveryKeySaved: true }).recoveryKeySaved).toBe(true);
	});

	it("only lets shared folders install recommended plugins once turned on", () => {
		expect(settingsFrom({ host: "https://h", spaceId: "s1" }).installRecommendedPlugins).toBe(false);
		expect(settingsFrom({ installRecommendedPlugins: true }).installRecommendedPlugins).toBe(true);
	});

	it("syncs plugin code only on a device that turned it on", () => {
		expect(settingsFrom({ configSync: { plugins: true } }).configSync.pluginCode).toBe(false);
		expect(settingsFrom({ configSync: { pluginCode: true } }).configSync.pluginCode).toBe(true);
	});

	it("fills in settings-sync categories added since the data was saved", () => {
		const s = settingsFrom({ configSync: { core: true } });
		expect(s.configSync).toEqual({ ...DEFAULT_SETTINGS.configSync, core: true });
	});
});
