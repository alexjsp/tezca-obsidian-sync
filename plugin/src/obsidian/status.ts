// What the status bar and the settings card say about sync.
import type { EngineStatus } from "../core/engine";

/** The dot's colour: green, yellow (busy or paused), grey or red. */
export type StatusState = "ok" | "busy" | "paused" | "off" | "err";

/** "Synced", "Offline · 3 changes waiting", … (sentence case; the status bar prefixes "Tezca: "). */
export function statusLabel(s: EngineStatus | null): [string, StatusState] {
	if (!s) return ["Stopped", "off"];
	if (s.conn === "unauthorized") return ["Access denied", "err"];
	if (s.conn === "update-required") return ["Update required", "err"];
	if (s.paused || s.heldDeletes) return ["Paused", "paused"];
	if (s.conn === "online") return s.ready && !s.busy ? ["Synced", "ok"] : ["Syncing…", "busy"];
	if (s.conn === "connecting") return ["Connecting…", "busy"];
	if (s.unsent) return [`Offline · ${s.unsent} ${s.unsent === 1 ? "change" : "changes"} waiting`, "off"];
	return ["Offline", "off"];
}

/** The status bar's text for a label: "Tezca: synced". */
export function statusBarText(label: string): string {
	return `Tezca: ${label[0].toLowerCase()}${label.slice(1)}`;
}
