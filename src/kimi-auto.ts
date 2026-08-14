/**
 * Kimi auto model switching (k3-256k ↔ k3) — a self-contained feature module.
 *
 * Kimi's k3 and k3-256k are the same model with different context windows
 * (1M vs 256K), and Moonshot preserves the KV cache across the switch. Two
 * automatic behaviors keep the session on the right tier — escalate when you
 * need the window, don't pay for it when you don't:
 *
 * Escalation (256K → 1M): when the 256K window fills up, escalating is
 * strictly better than compacting (no summarization loss, no cache drop).
 * The hook intercepts auto-compaction while k3-256k is active: switches the
 * model to k3 and cancels the compaction. Manual /compact is never
 * intercepted (explicit user intent), and once on k3 compaction proceeds
 * normally (nowhere left to escalate).
 *
 * Threshold compaction has no auto-retry, so the turn continues
 * uninterrupted. Overflow recovery would auto-retry after compacting;
 * canceling there means the user re-sends manually — but with 1M already
 * active, and it's rare (threshold escalation fires first).
 *
 * Fresh-session downgrade (1M → 256K): pi's setModel persists the model as
 * the global defaultModel, so an escalation (or an accidental manual pick)
 * leaks 1M — and its ~2× quota rate — into every subsequent session. On
 * session_start with no conversation yet (reason startup/new, only the
 * model_change/thinking_level_change meta entries pi writes at creation —
 * i.e. not -c/--continue, /resume, or /fork), switch back to k3-256k.
 * Mid-session model choices are never second-guessed (explicit user intent,
 * same rule as manual /compact), and neither are non-empty resumed sessions,
 * however small. Explicit CLI model selection (--model) and scoped model
 * lists without k3-256k (--models / enabledModels) are respected. Immediate
 * mid-session switches are left to /model — no dedicated command.
 *
 * Both behaviors share one persisted toggle, flipped with /kimi-auto [on|off]
 * (bare toggles). While on, the status line shows a dim "auto" tag after the
 * plan name; the tag is the discoverable state indicator, the command just
 * flips it. Note that k3 (1M) burns quota at ~2× the k3-256k rate (per
 * Kimi's model docs) — mentioned in the escalation notification.
 *
 * Interface with the rest of the extension (index.ts): exactly two members —
 * isOn() feeds the status-line tag, and opts.renderStatus lets the /kimi-auto
 * handler repaint that tag on the same render as the toggle. State, events
 * (session_start, session_before_compact), and the command are wired here.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PROVIDER = "kimi-coding";
const SMALL_MODEL = "k3-256k";
const LARGE_MODEL = "k3";
// Session entry types that only exist once a session has conversation
// content — vs the model_change/thinking_level_change meta entries pi
// appends to every session at creation (so they survive resume).
const CONTENT_ENTRY_TYPES = new Set(["message", "custom_message", "compaction", "branch_summary"]);

// --- persisted toggle --------------------------------------------------------
// State lives in the user-level agent dir (~/.pi/agent/, same place pi keeps
// settings.json/auth.json, overridable via PI_CODING_AGENT_DIR) — NOT next to
// the extension: installed as a git/npm package, that directory is pi-managed
// and gets reset+cleaned on update, wiping anything untracked.
// KIMI_STATE_FILE is a test hook; no effect in normal use.
const STATE_FILE =
	process.env.KIMI_STATE_FILE ??
	join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "kimi-state.json");

interface AutoState {
	auto: boolean;
}

function loadState(): AutoState {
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

function saveState(s: AutoState): void {
	try {
		writeFileSync(STATE_FILE, JSON.stringify(s) + "\n");
	} catch {
		/* read-only fs etc. — the toggle just won't survive a restart */
	}
}

// --- the feature ---------------------------------------------------------------

export interface KimiAuto {
	/** Current toggle state; read at render time so the status-line "auto"
	 *  tag follows a /kimi-auto flip on the same render. */
	isOn(): boolean;
}

export function createKimiAuto(pi: ExtensionAPI, opts: { renderStatus: (ctx: any) => void }): KimiAuto {
	let auto = loadState().auto;
	const persist = () => saveState({ auto });

	/** Switch model by id within the kimi-coding provider. Returns true on success. */
	async function switchModel(ctx: any, id: string): Promise<boolean> {
		const target = ctx.modelRegistry.find(PROVIDER, id);
		if (!target) return false;
		try {
			return await pi.setModel(target);
		} catch {
			return false; // no API key, runner mid-teardown, …
		}
	}

	/**
	 * Fresh-session auto-downgrade (k3 → k3-256k). pi's setModel persists the
	 * model as the global default, so an escalation (or an accidental manual
	 * pick) leaks 1M into every subsequent session. Only undo that at a fresh
	 * session boundary — mid-session model choices are explicit user intent
	 * and are never second-guessed, and neither are resumed/continued
	 * sessions (whatever their size).
	 */
	async function maybeDowngrade(reason: string, ctx: any): Promise<void> {
		if (!auto) return;
		if (reason !== "startup" && reason !== "new") return; // resume/fork/reload: leave as-is
		const m = ctx.model;
		if (m?.provider !== PROVIDER || m?.id !== LARGE_MODEL) return;
		// Explicit CLI model choice is user intent.
		if (process.argv.some((a) => a === "--model" || a.startsWith("--model="))) return;
		// Scoped model list (--models / enabledModels): only downgrade when
		// k3-256k is actually in scope.
		const scoped: any[] = (ctx.scopedModels as any[]) ?? [];
		if (scoped.length > 0 && !scoped.some((s) => s?.model?.provider === PROVIDER && s?.model?.id === SMALL_MODEL)) return;
		// Fresh = no conversation content yet. A fresh session is NOT empty:
		// pi appends model_change + thinking_level_change entries at creation,
		// so an entry-count check never sees zero — absence of content entries
		// is the real signal. A -c/--continue startup always has messages.
		let fresh = false;
		try {
			fresh = ctx.sessionManager.getEntries().every((e: any) => !CONTENT_ENTRY_TYPES.has(e?.type));
		} catch {
			return; // can't tell → conservative, leave the model alone
		}
		if (!fresh) return;
		if (await switchModel(ctx, SMALL_MODEL)) {
			if (ctx.hasUI) {
				ctx.ui.notify(`Fresh session — switched ${LARGE_MODEL} → ${SMALL_MODEL} (1M burns ~2× quota). /kimi-auto off to disable`, "info");
			}
		}
	}

	// /kimi-auto is registered lazily on the first session_start where a kimi
	// key is resolvable, mirroring zai-web's registerToolsIfKeyPresent. The API
	// key is not available in the factory (only in event handlers), so a command
	// registered unconditionally would show in /help for users with no kimi
	// provider configured (e.g. z.ai-only users) as a dead entry. registerCommand
	// writes to a live registry map read at dispatch and autocomplete time, so a
	// command registered here is visible immediately — the same mechanism
	// registerTool relies on to advertise tools from turn 1.
	let commandRegistered = false;
	async function registerCommandIfKeyPresent(ctx: any): Promise<void> {
		if (commandRegistered) return;
		const key = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER);
		if (!key) return;
		commandRegistered = true;
		pi.registerCommand("kimi-auto", {
			description: "Auto model switching (k3-256k ↔ 1M on demand): /kimi-auto [on|off]",
			handler: async (args, ctx) => {
				const a = (args ?? "").trim().toLowerCase();
				if (a === "on" || a === "off") auto = a === "on";
				else if (a === "") auto = !auto;
				else {
					ctx.ui.notify(`Kimi auto switching is ${auto ? "on" : "off"} — /kimi-auto [on|off]`, "info");
					return;
				}
				persist();
				opts.renderStatus(ctx); // the status-line "auto" tag follows immediately
				ctx.ui.notify(
					`Kimi auto model switching ${auto ? "on" : "off"} (escalate 256k → 1M instead of compacting; fresh sessions start back on 256k)`,
					"info",
				);
			},
		});
	}

	pi.on("session_start", async (event, ctx) => {
		await registerCommandIfKeyPresent(ctx);
		void maybeDowngrade(event.reason, ctx);
	});

	pi.on("session_before_compact", async (event, ctx) => {
		if (!auto) return;
		if (event.reason === "manual") return; // explicit /compact — never intercept
		const m = ctx.model;
		if (m?.provider !== PROVIDER || m?.id !== SMALL_MODEL) return; // already on k3 or another provider
		if (!(await switchModel(ctx, LARGE_MODEL))) return; // no model/key — let compaction proceed
		if (ctx.hasUI) {
			const hint = event.willRetry ? " — re-send to retry the interrupted turn" : "";
			// "warning", not "info": pi's TUI replaces a status line in place when
			// another one follows immediately, and the "Auto-compaction cancelled"
			// status emitted right after our cancel would overwrite an info notice
			// before it could ever be read. Warnings render as a distinct line.
			ctx.ui.notify(`Context full — switched ${SMALL_MODEL} → ${LARGE_MODEL} (1M, ~2× quota rate) instead of compacting${hint}`, "warning");
		}
		return { cancel: true };
	});

	return { isOn: () => auto };
}
