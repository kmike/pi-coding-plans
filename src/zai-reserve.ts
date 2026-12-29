/**
 * z.ai credit reserve — keep weekly credits back for the z.ai MCP tools.
 *
 * V3 model usage and MCP tools share the 5-hour and weekly CREDIT_LIMIT
 * windows. Soft stop refuses new z.ai prompts at/below the weekly floor and
 * lets the current run finish. Hard stop also makes a fresh check before every
 * provider request, waiting for usage propagation after a turn; it aborts on a
 * hit or when quota cannot be verified (fail closed). Legacy token plans with
 * a successful quota response are not reserve-limited.
 *
 * Quota is account-wide and asynchronous, so hard mode is a safeguard, not a
 * transactional guarantee. State: ~/.pi/agent/zai-state.json. ZAI_STATE_FILE,
 * PI_CODING_PLANS_RESERVE_FRESH_MS, and PI_CODING_PLANS_PROPAGATION_MS are test
 * hooks; no effect in normal use.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resetIn } from "./format";
import type { ZaiLimit, ZaiQuota } from "./adapters/zai";
import type { RefreshResult } from "./types";

const PROVIDER = "zai";
const STATE_FILE =
	process.env.ZAI_STATE_FILE ??
	join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "zai-state.json");

function envMs(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined) return fallback;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? value : fallback;
}

// Soft stops reuse a recent cache. Hard stops always fetch after the propagation
// wait, so a pre-propagation response can never satisfy the hard gate.
const FRESH_MS = envMs("PI_CODING_PLANS_RESERVE_FRESH_MS", 5000);
const PROPAGATION_MS = envMs("PI_CODING_PLANS_PROPAGATION_MS", 3000);

const UNIT_HOURS: Record<number, number> = { 3: 1, 4: 24, 6: 168, 5: 720 };

/** Window length in hours for a limit row (same mapping as the footer windows). */
export function zaiWindowHours(l: Pick<ZaiLimit, "unit" | "number">): number {
	return (UNIT_HOURS[l.unit] ?? 0) * (l.number || 1);
}

/** Human window name for messages: "5h", "weekly", "monthly", … */
export function zaiWindowLabel(l: Pick<ZaiLimit, "unit" | "number">): string {
	const wH = zaiWindowHours(l);
	if (wH === 168) return "weekly";
	if (wH === 720) return "monthly";
	return wH > 0 ? `${wH}h` : "credit";
}

/** Credits left in a V3 CREDIT_LIMIT row, or undefined for other row types. */
export function creditRemaining(l: ZaiLimit): number | undefined {
	if (!String(l.type ?? "").toUpperCase().includes("CREDIT")) return undefined;
	if (typeof l.remaining === "number" && Number.isFinite(l.remaining)) return Math.max(0, l.remaining);
	if (typeof l.usage === "number" && typeof l.currentValue === "number") {
		return Math.max(0, l.usage - l.currentValue);
	}
	if (typeof l.usage === "number" && typeof l.percentage === "number") {
		return Math.max(0, l.usage * (1 - l.percentage / 100));
	}
	return undefined;
}

/** True for a weekly CREDIT_LIMIT row, whether or not its balance is readable. */
function isWeeklyCreditRow(l: ZaiLimit): boolean {
	return String(l.type ?? "").toUpperCase().includes("CREDIT") && zaiWindowHours(l) === 168;
}

/** True for a weekly CREDIT_LIMIT row with a readable credit balance. */
export function isWeeklyCreditLimit(l: ZaiLimit): boolean {
	return isWeeklyCreditRow(l) && creditRemaining(l) !== undefined;
}

export interface ReserveHit {
	windowLabel: string;
	remaining: number;
	reserve: number;
	nextResetTime: number;
}

/** Return the weekly window at/below the floor, if any. Pure; <= 0 disables. */
export function reserveHit(quota: ZaiQuota | undefined, reserveCredits: number): ReserveHit | undefined {
	if (!(reserveCredits > 0) || !quota) return undefined;
	let hit: ReserveHit | undefined;
	for (const l of quota.limits ?? []) {
		if (!isWeeklyCreditLimit(l)) continue;
		const remaining = creditRemaining(l)!;
		if (remaining > reserveCredits) continue;
		if (!hit || remaining < hit.remaining) {
			hit = { windowLabel: zaiWindowLabel(l), remaining, reserve: reserveCredits, nextResetTime: l.nextResetTime };
		}
	}
	return hit;
}

// --- persisted setting -------------------------------------------------------
type ReserveMode = "soft" | "hard";
interface ReserveState { weeklyCredits: number; mode: ReserveMode }

/** Stored values from the first reserve prototype could be fractional; ceil them. */
function storedCredits(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
	const credits = Math.ceil(value);
	return Number.isSafeInteger(credits) ? credits : undefined;
}

function loadState(): ReserveState {
	try {
		const json = JSON.parse(readFileSync(STATE_FILE, "utf8"));
		// Migrate the prototype's reserveCredits key; its all-window semantics
		// deliberately become weekly-only.
		const weeklyCredits = storedCredits(json?.weeklyCredits ?? json?.reserveCredits);
		if (weeklyCredits !== undefined) {
			return { weeklyCredits, mode: json?.mode === "hard" ? "hard" : "soft" };
		}
	} catch { /* missing/corrupt → default off */ }
	return { weeklyCredits: 0, mode: "soft" };
}

function saveState(s: ReserveState): void {
	try {
		writeFileSync(STATE_FILE, JSON.stringify(s) + "\n");
	} catch { /* read-only fs etc. — the reserve just won't survive a restart */ }
}

// --- feature -----------------------------------------------------------------
export interface ZaiReserveDeps {
	getQuota(): ZaiQuota | undefined;
	getFetchedAt(): number | undefined;
	/** Session/provider generation, used to invalidate gates after an await. */
	getGeneration(): number;
	/** Fetch and commit quota, returning an explicit result. */
	refreshQuota(ctx: any): Promise<RefreshResult<ZaiQuota>>;
	renderStatus(ctx: any): void;
}

export interface ZaiReserve {
	/** Current weekly floor in credits; 0 means off. Read at render time. */
	weeklyCredits(): number;
}

type Decision =
	| { kind: "allow" }
	| { kind: "block"; hit: ReserveHit }
	| { kind: "unknown"; reason: string };

const HELP = [
	"/zai-reserve <credits> [soft|hard]  set weekly floor (initial mode: soft)",
	"/zai-reserve soft|hard              switch mode, keep floor",
	"/zai-reserve off                    disable",
	"soft: refuse new prompts at/below floor; current run continues",
	"hard: fresh check before next request; abort on hit or unknown quota",
].join("\n");

function stopMessage(hit: ReserveHit): string {
	const r = resetIn(hit.nextResetTime - Date.now());
	const resetTag = r ? (r === "now" ? ", resets now" : `, resets in ${r}`) : "";
	return `z.ai credit reserve reached: weekly window has ${hit.remaining} credits left (reserve ${hit.reserve}${resetTag}). Switch model or lower /zai-reserve; /zai-reserve off disables it. Web tools are not blocked by this reserve.`;
}

function unknownMessage(reason: string, hard: boolean): string {
	const action = hard
		? "Hard stop aborted the run before the next provider request."
		: "Soft stop allowed this prompt because quota could not be verified.";
	return `z.ai credit reserve could not verify weekly credits (${reason}). ${action} /zai-reserve off disables the reserve.`;
}

function unknownPromptMessage(reason: string): string {
	return `z.ai credit reserve could not verify weekly credits (${reason}). Hard stop refused the prompt. Re-send it after quota is available, or lower /zai-reserve; /zai-reserve off disables it.`;
}

/** Abortable sleep; resolves false when the run signal aborts. */
function delay(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
	return new Promise((resolve) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let done = false;
		const finish = (completed: boolean) => {
			if (done) return;
			done = true;
			if (timer) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve(completed);
		};
		const onAbort = () => finish(false);
		if (signal?.aborted) { finish(false); return; }
		timer = setTimeout(() => finish(true), ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export function createZaiReserve(pi: ExtensionAPI, deps: ZaiReserveDeps): ZaiReserve {
	let state = loadState();
	let lastTurnEndAt: number | undefined;
	const persist = () => saveState(state);

	function statusLine(): string {
		return state.weeklyCredits <= 0 ? "off" : `weekly ${state.weeklyCredits} credits (${state.mode} stop)`;
	}
	function helpText(): string {
		return `z.ai weekly credit reserve: ${statusLine()}\n${HELP}`;
	}
	function isZai(ctx: any): boolean {
		return ctx.model?.provider === PROVIDER;
	}
	function runSignal(ctx: any): AbortSignal | undefined {
		try { return ctx.signal; } catch { return undefined; }
	}

	/** Revalidate everything that can change while a gate is awaiting I/O. */
	function isCurrent(ctx: any, generation: number, hard: boolean): boolean {
		try {
			if (generation !== deps.getGeneration() || !isZai(ctx) || state.weeklyCredits <= 0) return false;
			return !hard || state.mode === "hard";
		} catch { return false; }
	}

	async function waitForPropagation(ctx: any): Promise<boolean> {
		if (lastTurnEndAt === undefined) return true;
		const remaining = PROPAGATION_MS - (Date.now() - lastTurnEndAt);
		return remaining <= 0 ? true : delay(remaining, runSignal(ctx));
	}

	function quotaDecision(quota: ZaiQuota | undefined): Decision {
		if (!quota) return { kind: "unknown", reason: "no quota data" };
		const limits = quota.limits ?? [];
		const weekly = limits.filter(isWeeklyCreditRow);
		if (weekly.length === 0) {
			// A known credit plan must not fall back to a token-only response.
			if (quota.version?.trim().toUpperCase() === "V3") {
				return { kind: "unknown", reason: "V3 weekly credit window unavailable" };
			}
			// Without a credit row, only a recognizable token response is allowlisted.
			const legacy = limits.some((l) => String(l.type ?? "").toUpperCase().includes("TOKEN"));
			return legacy ? { kind: "allow" } : { kind: "unknown", reason: "no weekly credit window" };
		}
		if (weekly.some((l) => creditRemaining(l) === undefined)) {
			return { kind: "unknown", reason: "weekly credit balance unavailable" };
		}
		const hit = reserveHit(quota, state.weeklyCredits);
		return hit ? { kind: "block", hit } : { kind: "allow" };
	}

	async function decide(ctx: any, hard: boolean): Promise<Decision> {
		const generation = deps.getGeneration();
		try {
			if (!isCurrent(ctx, generation, hard)) return { kind: "allow" };
			if (hard) {
				const completed = await waitForPropagation(ctx);
				if (!completed || !isCurrent(ctx, generation, hard)) return { kind: "allow" };
			}
			const cached = deps.getQuota();
			const fetchedAt = deps.getFetchedAt();
			const fresh = !!cached && fetchedAt !== undefined && Date.now() - fetchedAt < FRESH_MS;
			if (!hard && fresh) return quotaDecision(cached);

			const startedAt = Date.now();
			const result = await deps.refreshQuota(ctx);
			if (!isCurrent(ctx, generation, hard)) return { kind: "allow" };
			if (result.status === "ok") return quotaDecision(result.value);
			if (result.status === "error") return { kind: "unknown", reason: result.error };
			if (runSignal(ctx)?.aborted) return { kind: "allow" };
			// A newer request may have committed while this one was superseded.
			const latest = deps.getQuota();
			const latestFetchedAt = deps.getFetchedAt();
			if (latest && latestFetchedAt !== undefined && latestFetchedAt >= startedAt) {
				return quotaDecision(latest);
			}
			// Our completed response may have been superseded before it could be
			// committed. If no newer snapshot has landed, it is still the best
			// available decision input; supersession alone is not quota failure.
			if (result.status === "stale" && result.fetchedAt !== undefined) {
				return quotaDecision(result.value);
			}
			return { kind: "unknown", reason: `quota refresh ${result.status}` };
		} catch (e: any) {
			return { kind: "unknown", reason: e?.message ? String(e.message).slice(0, 60) : "quota check failed" };
		}
	}

	// Register unconditionally: a key can appear via mid-session /login, and
	// preconfiguring the reserve is useful. The command needs no key itself.
	pi.registerCommand("zai-reserve", {
		description: "z.ai weekly credit reserve: /zai-reserve <credits> [soft|hard] | off",
		handler: async (args, ctx) => {
			const tokens = (args ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
			if (tokens.length === 0) { ctx.ui.notify(helpText(), "info"); return; }
			if (tokens.length === 1 && tokens[0] === "off") {
				state = { weeklyCredits: 0, mode: state.mode };
				persist();
				deps.renderStatus(ctx);
				ctx.ui.notify("z.ai credit reserve off", "info");
				return;
			}
			if (tokens.length === 1 && (tokens[0] === "soft" || tokens[0] === "hard")) {
				state = { weeklyCredits: state.weeklyCredits, mode: tokens[0] };
				persist();
				deps.renderStatus(ctx);
				const note = state.weeklyCredits > 0 ? "" : " (reserve is off; set credits to enable)";
				ctx.ui.notify(`z.ai credit reserve mode: ${state.mode} stop — ${statusLine()}${note}`, "info");
				return;
			}

			// One positive whole-number credit amount with an optional mode.
			let credits: number | undefined;
			let mode: ReserveMode | undefined;
			for (const token of tokens) {
				if (token === "soft" || token === "hard") {
					if (mode !== undefined) { mode = undefined; credits = undefined; break; }
					mode = token;
				} else if (credits === undefined && /^\d+$/.test(token)) {
					const parsed = Number(token);
					if (!Number.isSafeInteger(parsed) || parsed <= 0) { credits = undefined; break; }
					credits = parsed;
				} else { credits = undefined; break; }
			}
			if (credits === undefined || tokens.length > 2) {
				const reason = tokens.length > 2
					? "Too many arguments."
					: tokens.some((t) => Number.isFinite(Number(t)))
						? "Credits must be a positive whole number; use /zai-reserve off to disable."
						: "Invalid reserve setting.";
				ctx.ui.notify(`${reason}\n${helpText()}`, "info");
				return;
			}
			state = { weeklyCredits: credits, mode: mode ?? state.mode };
			persist();
			deps.renderStatus(ctx);
			const behaviour = state.mode === "hard"
				? "new prompts stop; the next request aborts on a hit or unknown quota"
				: "new prompts stop; the current run continues";
			ctx.ui.notify(
				`z.ai weekly credit reserve set to ${credits} credits (${state.mode} stop): ${behaviour} at or below ${credits} weekly credits left. Web tools are not blocked by this reserve. /zai-reserve off disables it`,
				"info",
			);
		},
	});

	// Track turn boundaries without fetching. Hard mode waits out propagation
	// before its next fresh check; soft mode does no per-turn quota I/O.
	pi.on("session_start", () => { lastTurnEndAt = undefined; });
	pi.on("model_select", () => { lastTurnEndAt = undefined; });
	pi.on("before_agent_start", () => { lastTurnEndAt = undefined; });
	pi.on("turn_end", (_event, ctx) => { lastTurnEndAt = isZai(ctx) ? Date.now() : undefined; });
	pi.on("session_shutdown", () => { lastTurnEndAt = undefined; });

	// Soft stop (both modes). Soft quota errors warn but do not block; hard
	// quota errors refuse the prompt before a run starts.
	pi.on("input", async (_event, ctx) => {
		const hard = state.mode === "hard";
		const generation = deps.getGeneration();
		const decision = await decide(ctx, hard);
		if (!isCurrent(ctx, generation, hard)) return;
		if (decision.kind === "block") {
			try {
				ctx.ui.notify(`${stopMessage(decision.hit)}\nPrompt not sent; re-send it after changing model or reserve.`, "warning");
			} catch { /* notification failure must not turn a block into an allow */ }
			return { action: "handled" };
		}
		if (decision.kind === "unknown") {
			if (hard) {
				try { ctx.ui.notify(unknownPromptMessage(decision.reason), "warning"); } catch { /* still refuse */ }
				return { action: "handled" };
			}
			try { ctx.ui.notify(unknownMessage(decision.reason, false), "warning"); } catch { /* best effort */ }
		}
	});

	// Hard stop: fresh quota before every provider request. Abort first so a
	// notification error cannot turn a block into an allow.
	pi.on("before_provider_request", async (_event, ctx) => {
		if (state.mode !== "hard") return;
		const generation = deps.getGeneration();
		const decision = await decide(ctx, true);
		if (!isCurrent(ctx, generation, true) || decision.kind === "allow") return;
		ctx.abort();
		const message = decision.kind === "block"
			? `${stopMessage(decision.hit)}\nRun aborted before the next provider request.`
			: unknownMessage(decision.reason, true);
		try { ctx.ui.notify(message, "warning"); } catch { /* already aborted */ }
	});

	return { weeklyCredits: () => state.weeklyCredits };
}
