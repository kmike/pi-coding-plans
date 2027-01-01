/**
 * pi-coding-plans — coding-plan usage in pi's footer.
 *
 * One extension, one status key, one active plan at a time: the footer row
 * shows the plan whose provider matches the active model (currently: z.ai GLM
 * Coding Plan, Kimi Code, OpenCode Go, OpenRouter, Vercel Token Pass,
 * RouterPlus Pass). Since activation is keyed on the single active provider
 * (and, for Token Pass and RouterPlus Pass, the active model), exactly one
 * adapter renders at any moment. Plans whose provider isn't active — or which
 * have no API key configured — render nothing.
 *
 * Provider switches swap the row synchronously: the old plan's stats
 * vanish the moment the model changes, a dim "label …" placeholder covers
 * the new plan's first fetch, and each plan keeps its cache across
 * deactivation — switching back within the poll interval re-renders the
 * cached row without refetching, so cycling through providers never fetches
 * more often than the steady cadence.
 *
 * Layout: pi joins extension statuses on one line, sorted alphabetically by
 * status key and separated by a single space (interactive footer.js). The key
 * "coding-plans" sorts between pi-tps-footer's "0-tps" and zai-web's
 * "zai-web-mcp". The segment is wrapped in dim [ ] brackets so it reads as
 * one chip and is self-delineating on both edges — unlike a fixed edge pipe
 * ("│"), brackets can't collide with a neighbor's separator (tps's trailing
 * pipe, zai-web's conditional leading one).
 *
 * Kimi auto model switching (k3-256k ↔ k3) — escalate to 1M instead of
 * compacting, downgrade fresh sessions back to 256K, /kimi-auto toggle — is
 * a self-contained feature module: see src/kimi-auto.ts.
 *
 * z.ai credit reserve — soft/hard-stop z.ai model usage below a weekly credit
 * floor without gating MCP tool calls — is another self-contained module:
 * see src/zai-reserve.ts.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createZaiAdapter } from "./src/adapters/zai";
import { createKimiAdapter } from "./src/adapters/kimi";
import { opencodeGoAdapter } from "./src/adapters/opencode-go";
import { vercelAdapter } from "./src/adapters/vercel";
import { routerplusAdapter } from "./src/adapters/routerplus";
import { openrouterAdapter } from "./src/adapters/openrouter";
import { createKimiAuto } from "./src/kimi-auto";
import { createZaiReserve } from "./src/zai-reserve";
import type { PlanAdapter, RefreshResult } from "./src/types";

const STATUS_KEY = "coding-plans";
const POLL_MS = 60_000;
// Test hook: a short debounce makes the agent_end→refresh path testable
// without waiting 3s. No effect in normal use.
const AGENT_END_DEBOUNCE_MS = Number(process.env.PI_CODING_PLANS_DEBOUNCE_MS) || 3000;
// Quota gates await this fetch, so a stalled monitor endpoint must not stall a
// prompt or agent run indefinitely. Test hook; no effect in normal use.
const QUOTA_FETCH_TIMEOUT_MS = Number(process.env.PI_CODING_PLANS_FETCH_TIMEOUT_MS) || 5000;

/**
 * Per-plan lifecycle state. Caches survive deactivation (provider switch,
 * session end): quota data is account-level and time-based, so a plan
 * reactivated within POLL_MS re-renders its cached row without refetching.
 */
interface AdapterState {
	cached: any;
	lastError: string | undefined;
	/** Epoch ms when `cached` was fetched — the freshness clock for switch-backs. */
	fetchedAt: number | undefined;
	/** Last fetch resolved "nothing to show" (no API key) — never placeholder this plan. */
	silent: boolean;
	/** First fetch in flight — statusText shows a dim "label …" placeholder. */
	loading: boolean;
	/** Latest refresh request; only this request may commit its response. */
	refreshSeq: number;
}

export default function (pi: ExtensionAPI) {
	// Self-contained kimi auto-switching feature (src/kimi-auto.ts): owns its
	// state, /kimi-auto command, and its session_start/session_before_compact
	// handlers. The runtime only reads isOn() (via the kimi adapter, for the
	// status tag) and hands over renderStatus so a toggle repaints the tag on
	// the same render.
	const kimiAuto = createKimiAuto(pi, { renderStatus: (ctx) => render(ctx) });

	// z.ai credit reserve owns the /zai-reserve setting and its soft/hard-stop
	// gates; the adapter reads weeklyCredits() for the footer tag. Its deps are
	// wired after the core lifecycle handlers below so provider reconciliation
	// keeps its original synchronous event ordering.
	let zaiReserve: ReturnType<typeof createZaiReserve>;
	const zaiAdapter = createZaiAdapter(() => zaiReserve.weeklyCredits());
	const adapters: PlanAdapter<any>[] = [zaiAdapter, createKimiAdapter(kimiAuto.isOn), opencodeGoAdapter, openrouterAdapter, vercelAdapter, routerplusAdapter];
	const byProvider = new Map(adapters.map((a) => [a.provider, a]));
	const state = new Map<PlanAdapter<any>, AdapterState>(
		adapters.map((a) => [a, { cached: undefined, lastError: undefined, fetchedAt: undefined, silent: false, loading: false, refreshSeq: 0 }]),
	);

	let timer: ReturnType<typeof setInterval> | undefined;
	let debounce: ReturnType<typeof setTimeout> | undefined;
	let currentAdapter: PlanAdapter<any> | undefined;
	let boundCtx: any;
	// Generation + abort guard against the stale-ctx crash: refresh() is async
	// and touches ctx *after* an await. If /reload, /resume, /new, or /fork
	// tears down this session while a refresh is mid-fetch, the captured ctx
	// goes stale and ctx.ui throws. (Re)binding bumps gen and starts a fresh
	// AbortController; stop() bumps gen and aborts. refresh() captures the
	// generation and request sequence before awaiting and bails (without touching
	// ctx) if either changed — so a resolving fetch from a dead session or an
	// older request never reaches render() or overwrites newer quota.
	let gen = 0;
	let abortCtrl: AbortController | undefined;

	/** Build the status string, or undefined to leave the line empty. */
	function statusText(ctx: any): string | undefined {
		const adapter = currentAdapter;
		if (!adapter) return undefined;
		const st = state.get(adapter)!;
		const theme = ctx.ui.theme;
		let body: string | undefined;
		if (st.cached) body = adapter.parts(ctx, st.cached).join(theme.fg("dim", "  ·  "));
		else if (st.lastError) body = theme.fg("error", `${adapter.label} ${st.lastError}`);
		else if (st.loading) body = theme.fg("dim", `${adapter.label} …`);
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

	async function refresh(ctx: any): Promise<RefreshResult<any>> {
		const adapter = currentAdapter;
		if (!adapter) return { status: "inactive" };
		const st = state.get(adapter)!;
		const myGen = gen;
		const seq = ++st.refreshSeq;
		const timeoutCtrl = new AbortController();
		let runSignal: AbortSignal | undefined;
		let timedOut = false;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		const isCurrent = () => myGen === gen && seq === st.refreshSeq;
		const fail = (message: string): RefreshResult<any> => {
			st.lastError = message;
			st.loading = false;
			try {
				render(ctx);
			} catch {
				haltPolling();
				return { status: "stale" };
			}
			return { status: "error", error: message };
		};
		try {
			runSignal = ctx?.signal;
			timeout = setTimeout(() => {
				timedOut = true;
				timeoutCtrl.abort();
			}, QUOTA_FETCH_TIMEOUT_MS);
			const signals = [abortCtrl?.signal, runSignal, timeoutCtrl.signal].filter(
				(s): s is AbortSignal => s !== undefined,
			);
			const value = await adapter.fetch(ctx, st.cached, AbortSignal.any(signals));
			const fetchedAt = Date.now();
			// A newer request or session owns the cache. Preserve a completed
			// response for the caller's decision without committing it over newer data.
			if (!isCurrent()) {
				return timedOut ? { status: "stale" } : { status: "stale", value, fetchedAt };
			}
			if (timedOut) return fail("quota fetch timed out");
			st.cached = value;
			st.lastError = undefined;
			st.loading = false;
			st.fetchedAt = value ? fetchedAt : undefined;
			st.silent = !value; // resolved "nothing to show" (no API key)
			try {
				render(ctx);
			} catch {
				haltPolling();
				return { status: "stale" };
			}
			return { status: "ok", value };
		} catch (e: any) {
			if (!isCurrent()) return { status: "stale" };
			if (timedOut) return fail("quota fetch timed out");
			// Aborted by stop()/rebind or by the active run (Esc). Don't record or render.
			if (e?.name === "AbortError" || abortCtrl?.signal.aborted || runSignal?.aborted) {
				return { status: "aborted" };
			}
			return fail(e?.message ? String(e.message).slice(0, 60) : "error");
		} finally {
			if (timeout) clearTimeout(timeout);
			// adapter.fetch() can settle before all of its child requests. Cancel
			// anything left rather than clearing the only remaining timeout.
			timeoutCtrl.abort();
		}
	}

	/** Halt polling when a render proves the captured ctx is stale. */
	function haltPolling() {
		if (timer) { clearInterval(timer); timer = undefined; }
		if (debounce) { clearTimeout(debounce); debounce = undefined; }
		gen++; // invalidate every in-flight refresh on this closure
		abortCtrl?.abort();
		abortCtrl = undefined;
		currentAdapter = undefined;
		boundCtx = undefined;
	}

	/** The adapter whose plan covers the active model, or undefined. */
	function activeAdapter(ctx: any): PlanAdapter<any> | undefined {
		const adapter = byProvider.get(ctx.model?.provider);
		if (!adapter) return undefined;
		if (adapter.matches && !adapter.matches(ctx)) return undefined;
		return adapter;
	}

	function reconcile(ctx: any) {
		const adapter = activeAdapter(ctx);
		if (!adapter) {
			stop(ctx);
			return;
		}
		if (adapter !== currentAdapter || ctx !== boundCtx) {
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
			currentAdapter = adapter;
			boundCtx = ctx;
			// Repaint synchronously on the switch itself, so the previous
			// provider's row can't linger while the new plan's fetch is in
			// flight: renders the new plan's cached row if it has one, a dim
			// "label …" placeholder while its first fetch runs, or nothing for
			// a plan that already resolved to nothing (no API key).
			const st = state.get(adapter)!;
			st.loading = !st.cached && !st.lastError && !st.silent;
			render(ctx);
			// Refetch only with nothing to show or a cache older than the poll
			// interval: switching back to a plan whose data is still fresh
			// re-renders it without a request, so cycling through providers never
			// fetches more often than the usual cadence. A stale cache still
			// renders above (reset tags recompute from Date.now()) and is
			// replaced when the in-flight fetch lands.
			if (!st.cached || Date.now() - (st.fetchedAt ?? 0) >= POLL_MS) refresh(ctx);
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
		currentAdapter = undefined;
		boundCtx = undefined;
		// Caches are kept: quota data is account-level and freshness is
		// time-based, so a plan deactivated moments ago — by a provider switch
		// or a session end — still has data worth rendering instantly on
		// reactivation, without a refetch.
		try {
			ctx?.ui?.setStatus(STATUS_KEY, undefined);
		} catch {
			/* ctx may already be tearing down during shutdown */
		}
	}

	pi.on("session_start", (_event, ctx) => reconcile(ctx));
	pi.on("model_select", (_e, ctx) => reconcile(ctx));
	pi.on("agent_end", (_e, ctx) => {
		if (!currentAdapter) return;
		if (debounce) clearTimeout(debounce);
		debounce = setTimeout(() => refresh(ctx), AGENT_END_DEBOUNCE_MS); // quota updates server-side with a small delay
	});
	pi.on("session_shutdown", (_e, ctx) => stop(ctx));

	zaiReserve = createZaiReserve(pi, {
		getQuota: () => state.get(zaiAdapter)?.cached,
		getFetchedAt: () => state.get(zaiAdapter)?.fetchedAt,
		getGeneration: () => gen,
		refreshQuota: (ctx) => refresh(ctx),
		renderStatus: (ctx) => render(ctx),
	});
}
