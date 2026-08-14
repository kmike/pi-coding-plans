/**
 * pi-coding-plans — coding-plan usage in pi's footer.
 *
 * One extension, one status key, one active plan at a time: the footer row
 * shows the plan whose provider matches the active model (currently: z.ai GLM
 * Coding Plan, Kimi Code). Since activation is keyed on the single active
 * provider, exactly one adapter renders at any moment. Plans whose provider
 * isn't active — or which have no API key configured — are fully inert:
 * nothing to configure, nothing to disable.
 *
 * Layout: pi joins extension statuses on one line, sorted alphabetically by
 * status key and separated by a single space (interactive footer.js). The key
 * "coding-plans" sorts between pi-tps-footer's "0-tps" and zai-web's
 * "zai-web-mcp". The segment is wrapped in dim [ ] brackets so it reads as
 * one chip and is self-delineating on both edges — unlike a fixed edge pipe
 * ("│"), brackets can't collide with a neighbor's separator (tps's trailing
 * pipe, zai-web's conditional leading one).
 *
 * Kimi auto model switching (k3-256k ↔ k3)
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
 * Both behaviors share one persisted toggle (state lives at
 * ~/.pi/agent/kimi-state.json — see src/kimi-state.ts), flipped with
 * /kimi-auto [on|off] (bare toggles). While on, the status line shows a dim
 * "auto" tag after the plan name; the tag is the discoverable state
 * indicator, the command just flips it. Note that k3 (1M) burns quota at ~2×
 * the k3-256k rate (per Kimi's model docs) — mentioned in the escalation
 * notification.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { zaiAdapter } from "./src/adapters/zai";
import { createKimiAdapter } from "./src/adapters/kimi";
import { loadState, saveState } from "./src/kimi-state";
import type { PlanAdapter } from "./src/types";

const STATUS_KEY = "coding-plans";
const POLL_MS = 60_000;
// Test hook: a short debounce makes the agent_end→refresh path testable
// without waiting 3s. No effect in normal use.
const AGENT_END_DEBOUNCE_MS = Number(process.env.PI_CODING_PLANS_DEBOUNCE_MS) || 3000;

// --- kimi auto model switching ----------------------------------------------
const KIMI_PROVIDER = "kimi-coding";
const SMALL_MODEL = "k3-256k";
const LARGE_MODEL = "k3";
// Session entry types that only exist once a session has conversation
// content — vs the model_change/thinking_level_change meta entries pi
// appends to every session at creation (so they survive resume).
const CONTENT_ENTRY_TYPES = new Set(["message", "custom_message", "compaction", "branch_summary"]);

export default function (pi: ExtensionAPI) {
	let auto = loadState().auto;
	const persist = () => saveState({ auto });

	const adapters: PlanAdapter<any>[] = [zaiAdapter, createKimiAdapter(() => auto)];
	const byProvider = new Map(adapters.map((a) => [a.provider, a]));
	const state = new Map<PlanAdapter<any>, { cached: any; lastError: string | undefined }>(
		adapters.map((a) => [a, { cached: undefined, lastError: undefined }]),
	);

	let timer: ReturnType<typeof setInterval> | undefined;
	let debounce: ReturnType<typeof setTimeout> | undefined;
	let currentProvider: string | undefined;
	let boundCtx: any;
	// Generation + abort guard against the stale-ctx crash: refresh() is async
	// and touches ctx *after* an await. If /reload, /resume, /new, or /fork
	// tears down this session while a refresh is mid-fetch, the captured ctx
	// goes stale and ctx.ui throws. (Re)binding bumps gen and starts a fresh
	// AbortController; stop() bumps gen and aborts. refresh() captures the
	// generation before awaiting and bails (without touching ctx) if it
	// changed — so a resolving fetch from a dead session never reaches render().
	let gen = 0;
	let abortCtrl: AbortController | undefined;

	/** Build the status string, or undefined to leave the line empty. */
	function statusText(ctx: any): string | undefined {
		const adapter = currentProvider ? byProvider.get(currentProvider) : undefined;
		if (!adapter) return undefined;
		const st = state.get(adapter)!;
		const theme = ctx.ui.theme;
		let body: string | undefined;
		if (st.cached) body = adapter.parts(ctx, st.cached).join(theme.fg("dim", "  ·  "));
		else if (st.lastError) body = theme.fg("error", `${adapter.errorLabel} ${st.lastError}`);
		if (!body) return undefined;
		// Brackets make the segment self-delineating on both edges: unlike a fixed
		// edge pipe they can't collide with a neighbor's separator (tps's trailing
		// "│", zai-web's conditional leading one), so the plan group reads as one
		// chip no matter what surrounds it.
		//
		// The trailing NBSP (U+00A0) widens the gap to the next segment to 2
		// spaces. pi's footer sanitizes each status before joining segments with
		// a single space — it collapses ASCII space runs (/ +/g → " ") and trims
		// the string ends — so a plain trailing space is destroyed. NBSP survives
		// both rules (the regex matches only " ", and trim() sees the ANSI reset
		// code, not the NBSP), as long as it stays INSIDE the colored span.
		return theme.fg("dim", "[") + body + theme.fg("dim", "]\u00A0");
	}

	function render(ctx: any) {
		ctx.ui.setStatus(STATUS_KEY, statusText(ctx));
	}

	async function refresh(ctx: any) {
		const adapter = currentProvider ? byProvider.get(currentProvider) : undefined;
		if (!adapter) return;
		const st = state.get(adapter)!;
		const myGen = gen;
		try {
			st.cached = await adapter.fetch(ctx, st.cached, abortCtrl?.signal);
			st.lastError = undefined;
		} catch (e: any) {
			// Aborted by stop()/rebind — session is gone, ctx is stale. Don't record or render.
			if (e?.name === "AbortError") return;
			st.lastError = e?.message ? String(e.message).slice(0, 60) : "error";
		}
		// Session was replaced/reloaded/stopped while we were awaiting. The
		// captured ctx is now stale; touching ctx.ui would throw.
		if (myGen !== gen) return;
		try {
			render(ctx);
		} catch {
			// The ctx went stale without stop() running first — e.g. the session
			// runner was disposed via a path that didn't fire session_shutdown, or
			// a repeated session_start/model_select left our interval/debounce
			// bound to the old ctx. The gen guard above can't see this (gen never
			// bumped), so the render hits ctx.ui/ctx.model and throws via pi's
			// assertActive. Halt our own polling so we don't keep throwing into a
			// dead session (each toss would be an unhandled rejection crashing
			// the host); the next session_start/model_select rebinds us with a
			// fresh ctx. Mirrors stop()'s own defensive ctx.ui try/catch, minus
			// the setStatus call (which would itself throw on a stale ctx).
			if (timer) { clearInterval(timer); timer = undefined; }
			if (debounce) { clearTimeout(debounce); debounce = undefined; }
			abortCtrl?.abort();
			abortCtrl = undefined;
			gen++; // invalidate any other in-flight refresh on this closure
			currentProvider = undefined;
			boundCtx = undefined;
		}
	}

	function reconcile(ctx: any) {
		const p = ctx.model?.provider;
		if (!p || !byProvider.has(p)) {
			stop(ctx);
			return;
		}
		if (p !== currentProvider || ctx !== boundCtx) {
			// (Re)bind: fresh generation, abort in-flight fetches, refresh now,
			// new interval. The ctx !== boundCtx check covers a repeated
			// session_start/model_select that arrives without an intervening
			// session_shutdown: the old interval would keep ticking against the
			// stale ctx, so we rebind to the fresh one instead of relying on the
			// render-throw halt path to notice.
			if (timer) { clearInterval(timer); timer = undefined; }
			if (debounce) { clearTimeout(debounce); debounce = undefined; }
			gen++; // new generation owns this session; invalidates stray refreshes
			abortCtrl = new AbortController();
			if (p !== currentProvider) {
				// Provider switch: drop the previous plan's cache so its stale row
				// never flashes in the new provider's session.
				for (const [a, st] of state) {
					if (a.provider !== p) { st.cached = undefined; st.lastError = undefined; }
				}
			}
			currentProvider = p;
			boundCtx = ctx;
			refresh(ctx);
			timer = setInterval(() => refresh(ctx), POLL_MS);
		} else {
			render(ctx);
		}
	}

	function stop(ctx: any) {
		gen++; // invalidate any in-flight refresh so it bails before touching ctx
		abortCtrl?.abort();
		abortCtrl = undefined;
		if (timer) {
			clearInterval(timer);
			timer = undefined;
		}
		if (debounce) {
			clearTimeout(debounce);
			debounce = undefined;
		}
		currentProvider = undefined;
		boundCtx = undefined;
		for (const st of state.values()) {
			st.cached = undefined;
			st.lastError = undefined;
		}
		try {
			ctx?.ui?.setStatus(STATUS_KEY, undefined);
		} catch {
			/* ctx may already be tearing down during shutdown */
		}
	}

	/** Switch model by id within the kimi-coding provider. Returns true on success. */
	async function switchModel(ctx: any, id: string): Promise<boolean> {
		const target = ctx.modelRegistry.find(KIMI_PROVIDER, id);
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
		if (m?.provider !== KIMI_PROVIDER || m?.id !== LARGE_MODEL) return;
		// Explicit CLI model choice is user intent.
		if (process.argv.some((a) => a === "--model" || a.startsWith("--model="))) return;
		// Scoped model list (--models / enabledModels): only downgrade when
		// k3-256k is actually in scope.
		const scoped: any[] = (ctx.scopedModels as any[]) ?? [];
		if (scoped.length > 0 && !scoped.some((s) => s?.model?.provider === KIMI_PROVIDER && s?.model?.id === SMALL_MODEL)) return;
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
		const key = await ctx.modelRegistry.getApiKeyForProvider(KIMI_PROVIDER);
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
				render(ctx); // the status-line "auto" tag follows immediately
				ctx.ui.notify(
					`Kimi auto model switching ${auto ? "on" : "off"} (escalate 256k → 1M instead of compacting; fresh sessions start back on 256k)`,
					"info",
				);
			},
		});
	}

	pi.on("session_start", async (event, ctx) => {
		await registerCommandIfKeyPresent(ctx);
		reconcile(ctx);
		void maybeDowngrade(event.reason, ctx);
	});
	pi.on("model_select", (_e, ctx) => reconcile(ctx));
	pi.on("session_before_compact", async (event, ctx) => {
		if (!auto) return;
		if (event.reason === "manual") return; // explicit /compact — never intercept
		const m = ctx.model;
		if (m?.provider !== KIMI_PROVIDER || m?.id !== SMALL_MODEL) return; // already on k3 or another provider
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
	pi.on("agent_end", (_e, ctx) => {
		if (!currentProvider) return;
		if (debounce) clearTimeout(debounce);
		debounce = setTimeout(() => refresh(ctx), AGENT_END_DEBOUNCE_MS); // quota updates server-side with a small delay
	});
	pi.on("session_shutdown", (_e, ctx) => stop(ctx));
}
