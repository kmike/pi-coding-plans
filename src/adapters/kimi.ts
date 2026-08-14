/**
 * Kimi Code (moonshot.ai) adapter — plan quota usage for the "kimi-coding"
 * provider: the 5h rate-limit window + weekly limit.
 *
 * Data comes from the Kimi Code platform's usage endpoint (the same one the
 * Kimi Code CLI's /usage command reads; parser shape mirrored from
 * MoonshotAI/kimi-code packages/oauth/src/managed-usage.ts):
 *
 *   GET {origin}/coding/v1/usages   (Authorization: Bearer <api key>)
 *
 *   {
 *     "usage":  { "used": "1", "limit": "100", "resetTime": "<iso>" },  // weekly summary
 *     "limits": [
 *       {
 *         "window": { "duration": 300, "timeUnit": "TIME_UNIT_MINUTE" }, // 5h window
 *         "detail": { "used": "3", "limit": "100", "resetTime": "<iso>" }
 *       }
 *     ]
 *   }
 *
 * The plan name comes from a second endpoint (the /usages payload only has a
 * proto enum like LEVEL_INTERMEDIATE; /me has the marketing name):
 *
 *   GET {origin}/coding/v1/me   →   { "user_level_name": "Allegretto", ... }
 *
 * Numbers arrive as decimal strings; used/limit are percentage-scaled (limit
 * is typically 100).
 */

import { windowPart } from "../format";
import type { PlanAdapter } from "../types";

interface KimiWindow {
	duration: number; // raw duration
	timeUnit: string; // TIME_UNIT_MINUTE | TIME_UNIT_HOUR | TIME_UNIT_DAY | TIME_UNIT_WEEK
}

interface KimiDetail {
	used?: string | number;
	limit?: string | number;
	resetTime?: string; // ISO timestamp
}

interface KimiLimitEntry {
	window?: KimiWindow;
	detail?: KimiDetail;
}

interface ParsedRow {
	/** Window length in hours (used for pace projection). */
	windowH: number;
	used: number;
	limit: number;
	resetMs: number; // epoch ms, NaN if absent
}

export interface KimiCache {
	rows: ParsedRow[];
	level?: string; // plan name from /me; fetched lazily, then cached while the plan stays active
}

function toNum(v: unknown): number | undefined {
	if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
	if (typeof v === "string") {
		const n = Number(v);
		return Number.isFinite(n) ? n : undefined;
	}
	return undefined;
}

/** Window length in hours from the proto-style enum, or undefined if unknown. */
function windowHours(w?: KimiWindow): number | undefined {
	if (!w || typeof w.duration !== "number" || !Number.isFinite(w.duration)) return undefined;
	switch (w.timeUnit) {
		case "TIME_UNIT_MINUTE":
			return w.duration / 60;
		case "TIME_UNIT_HOUR":
			return w.duration;
		case "TIME_UNIT_DAY":
			return w.duration * 24;
		case "TIME_UNIT_WEEK":
			return w.duration * 168;
		default:
			return undefined;
	}
}

function parseRow(detail: KimiDetail | undefined, windowH: number | undefined): ParsedRow | undefined {
	if (!detail) return undefined;
	const used = toNum(detail.used);
	const limit = toNum(detail.limit);
	if (used === undefined && limit === undefined) return undefined;
	return {
		windowH: windowH ?? 0,
		used: used ?? 0,
		limit: limit ?? 0,
		resetMs: detail.resetTime ? Date.parse(detail.resetTime) : NaN,
	};
}

function parsePayload(json: any): ParsedRow[] {
	const rows: ParsedRow[] = [];
	// The "usage" summary is the plan's weekly limit; the backend omits its
	// window, so synthesize it (mirrors kimi-code's managed-usage.ts).
	const summary = parseRow(json?.usage, 168);
	if (summary) rows.push(summary);
	const limits: KimiLimitEntry[] = Array.isArray(json?.limits) ? json.limits : [];
	for (const l of limits) {
		const row = parseRow(l?.detail, windowHours(l?.window));
		if (row) rows.push(row);
	}
	// Shorter windows first (5h before weekly).
	rows.sort((a, b) => (a.windowH || Infinity) - (b.windowH || Infinity));
	return rows;
}

// --- peak hours -------------------------------------------------------------
// 429 "engine is currently overloaded" errors are more likely 14:00–17:00 on
// weekdays (timezone unstated; Beijing assumed, consistent with Moonshot
// being CN-based and Beijing observing no DST). Unlike z.ai's peak window
// this does NOT affect quota or billing — it's a transient capacity caveat —
// so the tag is dim, shown only during the window.
// Source: https://www.kimi.com/code/docs/en/kimi-code/error-reference.html
//
// (No quota-rate marker for k3: its ~2× rate vs k3-256k is explicit
// model-tier pricing the user chose, not a hidden time-based multiplier
// like z.ai's. The rate is mentioned once in the escalation notification,
// where the switch is implicit.)
function isPeakHours(now: Date): boolean {
	const bj = new Date(now.getTime() + 8 * 3_600_000); // shift to Beijing wall time
	const day = bj.getUTCDay(); // 0=Sun … 6=Sat
	if (day === 0 || day === 6) return false;
	const h = bj.getUTCHours();
	return h >= 14 && h < 17;
}

function endpointUrl(ctx: any, path: string): string {
	try {
		if (ctx.model?.baseUrl) return `${new URL(ctx.model.baseUrl).origin}${path}`;
	} catch {
		/* ignore */
	}
	return `https://api.kimi.com${path}`;
}

async function fetchUsage(ctx: any, signal?: AbortSignal): Promise<ParsedRow[] | undefined> {
	const key = await ctx.modelRegistry.getApiKeyForProvider("kimi-coding");
	if (!key) return undefined;
	const res = await fetch(endpointUrl(ctx, "/coding/v1/usages"), {
		headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
		signal,
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return parsePayload(await res.json());
}

/** Plan name ("Allegretto", …) from /me. Throws on HTTP error — caller decides whether to swallow. */
async function fetchLevel(ctx: any, signal?: AbortSignal): Promise<string | undefined> {
	const key = await ctx.modelRegistry.getApiKeyForProvider("kimi-coding");
	if (!key) return undefined;
	const res = await fetch(endpointUrl(ctx, "/coding/v1/me"), {
		headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
		signal,
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const json: any = await res.json();
	const name = json?.user_level_name;
	return typeof name === "string" && name.length > 0 ? name : undefined;
}

/**
 * @param getAuto reads the /kimi-auto preference (owned by index.ts) so the
 *   status-line "auto" tag reflects a toggle immediately, on the same render.
 */
export function createKimiAdapter(getAuto: () => boolean): PlanAdapter<KimiCache> {
	return {
		provider: "kimi-coding",
		errorLabel: "Kimi",

		async fetch(ctx: any, cached: KimiCache | undefined, signal?: AbortSignal): Promise<KimiCache | undefined> {
			// /me (plan name) rides along only until we have it — it rarely
			// changes, and a /me failure must not take down the usage display,
			// so its error is swallowed and retried on the next refresh.
			const [rows, lvl] = await Promise.all([
				fetchUsage(ctx, signal),
				cached?.level ? Promise.resolve(undefined) : fetchLevel(ctx, signal).catch(() => undefined),
			]);
			if (!rows) return undefined;
			return { rows, level: cached?.level ?? lvl };
		},

		parts(ctx: any, cached: KimiCache): string[] {
			const theme = ctx.ui.theme;
			// Brand casing per kimi.com / docs ("Kimi Code", "Kimi membership").
			const parts = [theme.fg("dim", `Kimi${cached.level ? ` ${cached.level}` : ""}`)];
			if (getAuto()) parts.push(theme.fg("dim", "auto")); // auto model switching indicator
			if (isPeakHours(new Date())) parts.push(theme.fg("dim", "peak"));
			for (const row of cached.rows) {
				if (row.limit <= 0) continue;
				const pct = Math.round((row.used / row.limit) * 100);
				parts.push(windowPart(theme, pct, row.windowH, row.resetMs - Date.now()));
			}
			return parts;
		},
	};
}
