/**
 * Kimi auto-switching preference, shared by the status-line "auto" tag and
 * the /kimi-auto command.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// State lives in the user-level agent dir (~/.pi/agent/, same place pi keeps
// settings.json/auth.json, overridable via PI_CODING_AGENT_DIR) — NOT next to
// the extension: installed as a git/npm package, that directory is pi-managed
// and gets reset+cleaned on update, wiping anything untracked.
// KIMI_STATE_FILE is a test hook; no effect in normal use.
const STATE_FILE =
	process.env.KIMI_STATE_FILE ??
	join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "kimi-state.json");

export interface KimiAutoState {
	auto: boolean;
}

export function loadState(): KimiAutoState {
	try {
		const json = JSON.parse(readFileSync(STATE_FILE, "utf8"));
		if (typeof json?.auto === "boolean") return { auto: json.auto };
		// Migrate the old split toggles (autoEscalate/autoDowngrade): the merged
		// mode is on only if both were on.
		if (json && ("autoEscalate" in json || "autoDowngrade" in json)) {
			return { auto: json.autoEscalate !== false && json.autoDowngrade !== false };
		}
		return { auto: true }; // no recognizable state → default on
	} catch {
		return { auto: true }; // missing/corrupt state → default on
	}
}

export function saveState(s: KimiAutoState): void {
	try {
		writeFileSync(STATE_FILE, JSON.stringify(s) + "\n");
	} catch {
		/* read-only fs etc. — the toggle just won't survive a restart */
	}
}
