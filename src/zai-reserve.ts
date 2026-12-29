/**
 * z.ai credit reserve — keep weekly credits back for the z.ai MCP tools.
 *
 * V3 plans share one credit pool between model usage and MCP tool calls
 * (web search, web fetch, zread); both draw from the 5-hour and weekly
 * CREDIT_LIMIT windows. Each MCP call costs 1.2 credits at the current
 * multipliers. With a weekly reserve floor configured, stop spending credits
 * on the z.ai *model* while leaving the web tools callable:
 *
 * - Soft stop: a new prompt on the z.ai model is refused once the weekly
 *   window has <= reserve credits left. The current run is left alone.
 * - Hard stop: same as soft, and a request already in the run is aborted
 *   before it reaches the provider if the weekly quota has crossed the floor
 *   since the run started (for example after a tool-call turn, or when another
 *   client spent the credits).
 *
 * Only the weekly window is reserved: the 5-hour window resets too often to
 * reserve against (a floor there would block most of the working day), and
 * weekly credits are the budget that actually runs out. Legacy token-window
 * plans (TOKENS_LIMIT) have no credit balance and are unaffected.
 *
 * State lives in ~/.pi/agent/zai-state.json (like kimi-auto), not next to the
 * extension, which pi resets on package updates. ZAI_STATE_FILE and
 * PI_CODING_PLANS_RESERVE_FRESH_MS are test hooks; no effect in normal use.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resetIn } from "./format";
import type { ZaiLimit, ZaiQuota } from "./adapters/zai";

const PROVIDER = "zai";
const STATE_FILE =
	process.env.ZAI_STATE_FILE ??
	join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "zai-state.json");
// Re-fetch before a gate decision when the cached quota is older than this;
// turn_end refreshes every turn, so this mostly catches prompts that start
// after an idle gap or quota spent by another client.
const FRESH_MS = Number(process.env.PI_CODING_PLANS_RESERVE_FRESH_MS) || 5000;

// --- quota window helpers ----------------------------------------------------
const UNIT_HOURS: Record<number, number> = {
	3: 1, // hour
	4: 24, // day
	6: 168, // week
	5: 720, // month (~30d)
};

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

/** True for a weekly CREDIT_LIMIT row with a readable credit balance. */
export function isWeeklyCreditLimit(l: ZaiLimit): boolean {
	return zaiWindowHours(l) === 168 && creditRemaining(l) !== undefined;
}

export interface ReserveHit {
	windowLabel: string;
	remaining: number;
	reserve: number;
	/** Epoch ms until reset; NaN when the server supplied none. */
	nextResetTime: number;
}

/**
 * Return the weekly credit window when it is at or below the reserve floor,
 * or undefined when it has not crossed it (or the plan has no weekly credit
 * row). Pure: pass `reserveCredits <= 0` to disable.
 */
export function reserveHit(quota: ZaiQuota | undefined, reserveCredits: number): ReserveHit | undefined {
	if (!(reserveCredits > 0) || !quota) return undefined;
	let hit: ReserveHit | undefined;
	for (const l of quota.limits ?? []) {
		if (!isWeeklyCreditLimit(l)) continue;
		const remaining = creditRemaining(l)!;
		if (remaining > reserveCredits) continue;
		if (!hit || remaining < hit.remaining) {
			hit = {
				windowLabel: zaiWindowLabel(l),
				remaining,
				reserve: reserveCredits,
				nextResetTime: l.nextResetTime,
			};
		}
	}
	return hit;
}

// --- persisted setting -------------------------------------------------------
type ReserveMode = "soft" | "hard";

interface ReserveState {
	weeklyCredits: number;
	mode: ReserveMode;
}

function loadState(): ReserveState {
	try {
		const json = JSON.parse(readFileSync(STATE_FILE, "utf8"));
		const credits = json?.weeklyCredits;
		if (typeof credits === "number" && Number.isFinite(credits) && credits >= 0) {
			return { weeklyCredits: credits, mode: json?.mode === "hard" ? "hard" : "soft" };
		}
	} catch {
		/* missing/corrupt → default off */
	}
	return { weeklyCredits: 0, mode: "soft" };
}

function saveState(s: ReserveState): void {
	try {
		writeFileSync(STATE_FILE, JSON.stringify(s) + "\n");
	} catch {
		/* read-only fs etc. — the reserve just won't survive a restart */
	}
}

// --- feature -----------------------------------------------------------------
export interface ZaiReserveDeps {
	/** Cached z.ai quota from the adapter, if any. */
	getQuota(): ZaiQuota | undefined;
	/** Epoch ms of the cached quota (freshness clock). */
	getFetchedAt(): number | undefined;
	/** Refresh the z.ai quota now (uses the extension's normal stale-ctx guards). */
	refreshQuota(ctx: any): Promise<void>;
	/** Repaint the footer after the reserve setting changes. */
	renderStatus(ctx: any): void;
}

export interface ZaiReserve {
	/** Current weekly floor in credits; 0 means off. Read at render time. */
	weeklyCredits(): number;
}

function fmtCredits(n: number): string {
	return String(Math.round(n));
}

function stopMessage(hit: ReserveHit): string {
	const r = resetIn(hit.nextResetTime - Date.now());
	const resetTag = r ? (r === "now" ? ", resets now" : `, resets in ${r}`) : "";
	return `z.ai credit reserve reached: weekly window has ${fmtCredits(hit.remaining)} credits left (reserve ${fmtCredits(hit.reserve)}${resetTag}). Switch model or raise /zai-reserve; web tools stay available.`;
}

const USAGE = "/zai-reserve <credits> [soft|hard] | /zai-reserve soft|hard [credits] | /zai-reserve off";
const HELP = [
	"/zai-reserve <credits> [soft|hard]  set weekly floor (soft default)",
	"/zai-reserve soft|hard              switch mode, keep floor",
	"/zai-reserve off                    disable",
	"soft: stop new prompts below the floor; hard: also abort in-flight requests",
].join("\n");

export function createZaiReserve(pi: ExtensionAPI, deps: ZaiReserveDeps): ZaiReserve {
	let state = loadState();
	const persist = () => saveState(state);

	function statusLine(): string {
		if (state.weeklyCredits <= 0) return "off";
		return `weekly ${fmtCredits(state.weeklyCredits)} credits (${state.mode} stop)`;
	}

	function isZai(ctx: any): boolean {
		return ctx.model?.provider === PROVIDER;
	}

	/** Evaluate the reserve after making sure the quota cache is reasonably fresh. */
	async function hitNow(ctx: any): Promise<ReserveHit | undefined> {
		if (!(state.weeklyCredits > 0) || !isZai(ctx)) return undefined;
		const fetchedAt = deps.getFetchedAt();
		if (!deps.getQuota() || fetchedAt === undefined || Date.now() - fetchedAt >= FRESH_MS) {
			await deps.refreshQuota(ctx);
		}
		return reserveHit(deps.getQuota(), state.weeklyCredits);
	}

	/** Parse a positive credit amount; 0/negative/NaN are invalid (use `off`). */
	function parseCredits(token: string): number | undefined {
		const n = Number(token);
		return Number.isFinite(n) && n > 0 ? n : undefined;
	}

	// Command is registered lazily once a z.ai key is resolvable — same reason
	// as kimi-auto's lazy registration: no dead entry in /help for users who
	// don't have a z.ai plan configured. The API key is only available in
	// event handlers, not in the factory.
	let commandRegistered = false;
	async function registerCommandIfKeyPresent(ctx: any): Promise<void> {
		if (commandRegistered) return;
		const key = await ctx.modelRegistry?.getApiKeyForProvider(PROVIDER);
		if (!key) return;
		commandRegistered = true;
		pi.registerCommand("zai-reserve", {
			description: `z.ai weekly credit reserve (soft/hard stop): ${USAGE}`,
			handler: async (args, ctx) => {
				const tokens = (args ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);

				if (tokens.length === 0) {
					ctx.ui.notify(`z.ai weekly credit reserve: ${statusLine()}\n${HELP}`, "info");
					return;
				}
				if (tokens.length === 1 && tokens[0] === "off") {
					state = { weeklyCredits: 0, mode: state.mode };
					persist();
					deps.renderStatus(ctx);
					ctx.ui.notify("z.ai credit reserve off", "info");
					return;
				}

				// One token: a credit amount (keep current mode) or a mode (keep floor).
				if (tokens.length === 1 && (tokens[0] === "soft" || tokens[0] === "hard")) {
					state = { weeklyCredits: state.weeklyCredits, mode: tokens[0] };
					persist();
					deps.renderStatus(ctx);
					const note = state.weeklyCredits > 0 ? "" : " (reserve is off; set credits to enable)";
					ctx.ui.notify(`z.ai credit reserve mode: ${state.mode} stop — ${statusLine()}${note}`, "info");
					return;
				}

				// One or two tokens: credits with an optional mode (either order).
				let credits: number | undefined;
				let mode: ReserveMode | undefined;
				for (const t of tokens) {
					if (t === "soft" || t === "hard") {
						if (mode !== undefined) { mode = undefined; credits = undefined; break; }
						mode = t;
					} else if (credits === undefined) {
						credits = parseCredits(t);
						if (credits === undefined) break;
					} else {
						credits = undefined;
						break;
					}
				}
				if (credits === undefined || tokens.length > 2) {
					if (tokens.length > 1 || Number.isFinite(Number(tokens[0]))) {
						ctx.ui.notify(`Reserve must be a positive number of credits; use /zai-reserve off to disable — ${USAGE}`, "info");
					} else {
						ctx.ui.notify(`z.ai weekly credit reserve: ${statusLine()} — ${USAGE}`, "info");
					}
					return;
				}
				state = { weeklyCredits: credits, mode: mode ?? state.mode };
				persist();
				deps.renderStatus(ctx);
				const behaviour =
					state.mode === "hard"
						? "new z.ai prompts stop and in-flight z.ai requests abort"
						: "new z.ai prompts stop";
				ctx.ui.notify(
					`z.ai weekly credit reserve set to ${fmtCredits(credits)} credits (${state.mode} stop): ${behaviour} below ${fmtCredits(credits)} weekly credits left; web tools stay available. /zai-reserve off to disable`,
					"info",
				);
			},
		});
	}

	pi.on("session_start", async (_event, ctx) => {
		await registerCommandIfKeyPresent(ctx);
	});

	// Soft stop (both modes): refuse a new prompt on the z.ai model while the
	// weekly reserve is hit.
	pi.on("input", async (_event, ctx) => {
		const hit = await hitNow(ctx);
		if (!hit) return;
		ctx.ui.notify(stopMessage(hit), "warning");
		return { action: "handled" };
	});

	// Hard stop: abort an in-flight z.ai request before it reaches the provider.
	// ctx.abort() flips the run's AbortSignal synchronously before the provider
	// stream sends the request, so no credits are spent on this turn.
	pi.on("before_provider_request", async (_event, ctx) => {
		if (state.mode !== "hard") return; // soft stop lets the current run finish
		const hit = await hitNow(ctx);
		if (!hit) return;
		ctx.ui.notify(stopMessage(hit), "warning");
		ctx.abort();
	});

	// Refresh after each turn so the next request's hard-stop check has current
	// weekly quota (the agent loop may issue several model requests in one run).
	pi.on("turn_end", async (_event, ctx) => {
		if (!(state.weeklyCredits > 0) || !isZai(ctx)) return;
		await deps.refreshQuota(ctx);
	});

	return { weeklyCredits: () => state.weeklyCredits };
}
