// The plugin's per-device settings (data.json) and how older ones are read.
import { NO_CONFIG, type ConfigCategories } from "./core/config-sync";

export interface TezcaSettings {
	host: string;
	spaceId: string;
	deviceId: string;
	deviceName: string;
	displayName: string;
	color: string;
	hostRole: string;
	debug: boolean;
	/** Which parts of the config folder sync from this device (all off by default). */
	configSync: ConfigCategories;
	/** Shared folders' recommended plugins can be installed and turned on from Tezca (off by default: Tezca only lists them). */
	installRecommendedPlugins: boolean;
	/** The first-run profile screen has been shown on this device. */
	profileAsked: boolean;
	/** A picture chosen before sync was set up, published once it starts. */
	pendingAvatar: string;
	/**
	 * The person confirmed they saved the recovery key of the identity this device set up. False
	 * only after closing that screen without confirming: settings and the status bar remind them.
	 * Devices set up before this was asked count as confirmed.
	 */
	recoveryKeySaved: boolean;
}

export const DEFAULT_SETTINGS: TezcaSettings = {
	host: "",
	spaceId: "",
	deviceId: "",
	deviceName: "",
	displayName: "",
	color: "",
	hostRole: "",
	debug: false,
	configSync: { ...NO_CONFIG },
	installRecommendedPlugins: false,
	profileAsked: false,
	pendingAvatar: "",
	recoveryKeySaved: true,
};

/** Settings from saved data (anything missing takes its default). */
export function settingsFrom(data: unknown): TezcaSettings {
	const saved = (data && typeof data === "object" ? data : {}) as Partial<TezcaSettings>;
	const s: TezcaSettings = Object.assign({}, DEFAULT_SETTINGS, saved);
	s.configSync = { ...NO_CONFIG, ...(saved.configSync ?? {}) };
	s.recoveryKeySaved = saved.recoveryKeySaved !== false;
	return s;
}
