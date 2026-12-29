/**
 * OpenCode Go adapter — subscription usage for the "opencode-go" provider,
 * plus a peak-hours tag on DeepSeek models.
 *
 * Data comes from the Go usage endpoint (authenticated with the OpenCode Go
 * API key as a Bearer token):
 *
 *   GET {origin}/inference/go/v1/usage
 *     → { usage: {
 *           rolling: { status, percent, resetsAt },  // 5-hour limit
 *           weekly:  { status, percent, resetsAt },  // Monday 00:00 UTC reset
 *           monthly: { status, percent, resetsAt },  // billing-cycle allowance
 *         } }
 *
 * OpenCode's own client still reads the older /zen/go/v1/usage path; both
 * answer the same payload today, so fetch falls back to it on a 404. HTTP 401
 * is a bad key; 403 means the key isn't covered by a Go subscription and its
 * JSON error message is shown instead of a bare status code.
 *
 * The Go model catalogue publishes the time-based multipliers in each model's
 * cost metadata:
 *
 *   GET https://opencode.ai/inference/go/v1/models
 *
 * DeepSeek models carry a 2× allowance multiplier during Mon–Fri
 * 01:00–04:00 and 06:00–10:00 UTC. The condition is taken verbatim from that
 * API's `cost.multipliers` metadata:
 *
 *   utc_days in mon..fri && (
 *     (utc_hours >= 01:00 && utc_hours < 04:00) ||
 *     (utc_hours >= 06:00 && utc_hours < 10:00)
 *   )
 *
 * Other Go models have no time multiplier, so the tag is shown only when the
 * active model is a DeepSeek model. Like z.ai's peak tag it is warning-colored
 * because the window genuinely consumes the allowance faster (2×), unlike
 * Kimi's former hint-only tag.
 */

import { windowPart } from "../format";
import type { PlanAdapter } from "../types";

const LABEL = "OpenCode Go";

/** Window lengths in hours. Monthly is the average Gregorian month: the
 *  billing cycle varies 28–31 days and the payload has only resetsAt, no
 *  cycle start. */
const METERS: ReadonlyArray<readonly [key: string, windowH: number]> = [
	["rolling", 5],
	["weekly", 168],
	["monthly", 730],
];

interface GoRow {
	pct: number;
	windowH: number;
	resetMs: number;
}

export interface OpenCodeGoQuota {
	rows: GoRow[];
}

/** True during OpenCode Go's DeepSeek peak multiplier window. Pure; UTC-only. */
export function isDeepSeekPeakHours(now: Date): boolean {
	const dow = now.getUTCDay(); // 0=Sun … 6=Sat
	if (dow === 0 || dow === 6) return false; // weekend is always off-peak
	const utcH = now.getUTCHours() + now.getUTCMinutes() / 60;
	return (utcH >= 1 && utcH < 4) || (utcH >= 6 && utcH < 10);
}

/** Whether a model id is a DeepSeek model (the only Go models with a peak multiplier). */
export function isDeepSeekModel(modelId: unknown): boolean {
	return typeof modelId === "string" && modelId.toLowerCase().includes("deepseek");
}

/** Whether the footer should show the peak tag for this model at this time. */
export function showPeakTag(now: Date, modelId: unknown): boolean {
	return isDeepSeekModel(modelId) && isDeepSeekPeakHours(now);
}

function originFor(ctx: any): string {
	try {
		if (ctx.model?.baseUrl) return new URL(ctx.model.baseUrl).origin;
	} catch {
		/* ignore */
	}
	return "https://opencode.ai";
}

function parseUsage(json: any): OpenCodeGoQuota {
	const usage = json?.usage;
	if (!usage || typeof usage !== "object") throw new Error("unexpected response");
	const rows: GoRow[] = [];
	for (const [key, windowH] of METERS) {
		const meter = usage[key];
		const raw = meter?.percent;
		const pct = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
		if (!Number.isFinite(pct)) continue;
		const resetMs = typeof meter?.resetsAt === "string" ? Date.parse(meter.resetsAt) : NaN;
		rows.push({ pct: Math.round(pct), windowH, resetMs });
	}
	// All three meters are expected. An empty object would otherwise render a
	// bare "OpenCode Go" label instead of surfacing a changed response shape.
	if (rows.length === 0) throw new Error("unexpected response");
	return { rows };
}

const USAGE_PATHS = ["/inference/go/v1/usage", "/zen/go/v1/usage"];

async function fetchUsage(key: string, origin: string, signal?: AbortSignal): Promise<any> {
	let res: Response | undefined;
	for (const path of USAGE_PATHS) {
		res = await fetch(`${origin}${path}`, {
			headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
			signal,
		});
		if (res.status !== 404) break;
	}
	if (!res) throw new Error("request failed");
	if (!res.ok) {
		if (res.status === 403) {
			// The JSON error explains why the key isn't covered; the footer
			// prefix already carries the brand, so drop a leading "OpenCode Go ".
			const msg = await res.json().then((j: any) => j?.error?.message).catch(() => undefined);
			if (typeof msg === "string" && msg) throw new Error(msg.replace(/^OpenCode Go\s+/, ""));
		}
		throw new Error(`HTTP ${res.status}`);
	}
	return res.json();
}

export const opencodeGoAdapter: PlanAdapter<OpenCodeGoQuota> = {
	provider: "opencode-go",
	label: LABEL,

	async fetch(ctx: any, _cached: OpenCodeGoQuota | undefined, signal?: AbortSignal): Promise<OpenCodeGoQuota | undefined> {
		const key = await ctx.modelRegistry.getApiKeyForProvider("opencode-go");
		if (!key) return undefined;
		return parseUsage(await fetchUsage(key, originFor(ctx), signal));
	},

	parts(ctx: any, cached: OpenCodeGoQuota): string[] {
		const theme = ctx.ui.theme;
		const parts = [theme.fg("dim", LABEL)];
		if (showPeakTag(new Date(), ctx.model?.id)) parts.push(theme.fg("warning", "peak"));
		for (const row of cached.rows) {
			parts.push(windowPart(theme, row.pct, row.windowH, row.resetMs - Date.now()));
		}
		return parts;
	},
};
