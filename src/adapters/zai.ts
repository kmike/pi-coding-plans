/**
 * z.ai GLM Coding Plan adapter — token-quota usage (the 5h/7d prompt windows)
 * for the z.ai (global) provider.
 *
 * Data comes from z.ai's monitor endpoint (captured from a browser HAR of the
 * z.ai dashboard):
 *
 *   GET {host}/api/monitor/usage/quota/limit   (Authorization: Bearer <ZAI_API_KEY>)
 *
 * The monthly MCP-call budget (TIME_LIMIT entries) is deliberately skipped —
 * it's consumed by web_search/web_fetch, independent of the active model and
 * of these token budgets, and is shown by the zai-web extension instead.
 */

import { windowPart } from "../format";
import type { PlanAdapter } from "../types";

// --- GLM Coding Plan peak hours (plan-agnostic window indicator) -------------
// During Mon–Fri 14:00–18:00 Singapore Standard Time (UTC+8) GLM Coding Plan
// quota burns faster than off-peak — but the exact rate depends on plan
// generation (Legacy V2 / Team: 3× for GLM-5.2 / GLM-5-Turbo, 1× for the rest;
// new credits plan: 1× peak, 0.5× off-peak for every model). The API exposes no
// plan-generation field (only the tier "level"), so rather than hardcode one
// plan's rate we show a plan-agnostic "peak" tag during the window and leave the
// number unspecified — correct out of the box for every plan, with no
// owner-specific assumptions. The tag is warning-colored, NOT dim like the kimi
// adapter's peak tag: kimi's peak is only a 429-overload hint with no quota
// effect, whereas z.ai's peak window genuinely consumes quota faster.
//
// Window: Mon–Fri 14:00–18:00 SGT = Mon–Fri 06:00–10:00 UTC. SGT observes no
// DST, so the UTC window is stable year-round and the SGT weekday matches the
// UTC weekday here — the check needs no local-timezone assumption and is
// correct wherever the user is. Weekend is always off-peak.
// Sources: https://docs.z.ai/devpack/notice/usage-revision , https://docs.z.ai/devpack/overview
const PEAK_START_UTC_H = 6; // 14:00 SGT
const PEAK_END_UTC_H = 10; // 18:00 SGT

/** True during the GLM Coding Plan peak window (Mon–Fri 14:00–18:00 SGT).
 *  Pure; UTC-only; timezone-independent. */
export function isPeakHours(now: Date): boolean {
	const dow = now.getUTCDay(); // 0=Sun … 6=Sat
	if (dow === 0 || dow === 6) return false; // weekend is always off-peak
	const utcH = now.getUTCHours() + now.getUTCMinutes() / 60;
	return utcH >= PEAK_START_UTC_H && utcH < PEAK_END_UTC_H;
}

// --- quota window lengths ----------------------------------------------------
// Each limits[] entry carries `unit` (an enum) and `number` (the multiplier).
// Window length = number × UNIT_HOURS[unit]. Verified against the live
// /api/monitor/usage/quota/limit payload (2026-06-30):
//   TIME_LIMIT   unit=5 number=1 → 720h ≈ 30d  (monthly MCP-call budget)
//   TOKENS_LIMIT unit=3 number=5 → 5h         (5-hour prompt quota)
//   TOKENS_LIMIT unit=6 number=1 → 168h = 7d  (weekly prompt quota)
// 4 (day) is inferred, not yet observed.
const UNIT_HOURS: Record<number, number> = {
	3: 1, // hour
	4: 24, // day (inferred)
	6: 168, // week
	5: 720, // month (~30d)
};

interface ZaiLimit {
	type: "TIME_LIMIT" | "TOKENS_LIMIT" | string;
	unit: number;
	number: number;
	usage?: number; // TIME_LIMIT: quota size
	currentValue?: number; // TIME_LIMIT: used so far
	percentage: number;
	nextResetTime: number; // epoch ms
}

export interface ZaiQuota {
	limits: ZaiLimit[];
	level: string;
}

const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : "");

function hostFor(model?: { baseUrl?: string }): string {
	try {
		if (model?.baseUrl) return new URL(model.baseUrl).origin;
	} catch {
		/* ignore */
	}
	return "https://api.z.ai";
}

export const zaiAdapter: PlanAdapter<ZaiQuota> = {
	provider: "zai",
	errorLabel: "zai",

	async fetch(ctx: any, _cached: ZaiQuota | undefined, signal?: AbortSignal): Promise<ZaiQuota | undefined> {
		const key = await ctx.modelRegistry.getApiKeyForProvider("zai");
		if (!key) return undefined;
		const url = `${hostFor(ctx.model)}/api/monitor/usage/quota/limit`;
		const res = await fetch(url, { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }, signal });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const json: any = await res.json();
		if (!json?.success && json?.code !== 200) throw new Error(json?.msg || "request failed");
		return { limits: json.data?.limits ?? [], level: json.data?.level ?? "" };
	},

	parts(ctx: any, cached: ZaiQuota): string[] {
		const theme = ctx.ui.theme;
		const parts = [theme.fg("dim", `zai${cached.level ? ` ${cap(cached.level)}` : ""}`)];
		// Plan-agnostic peak-window indicator (see isPeakHours). Warning-colored,
		// not dim like kimi's peak tag: z.ai's peak window genuinely burns quota
		// faster (Legacy V2: 3× on advanced models; new plan: 1× vs 0.5× off-peak),
		// unlike kimi's which is only a 429-overload hint with no quota effect. No
		// rate number — the multiplier is plan-dependent and not API-exposed.
		if (isPeakHours(new Date())) parts.push(theme.fg("warning", "peak"));
		for (const l of cached.limits) {
			// The TIME_LIMIT entry is the monthly MCP-call budget — a separate
			// budget from these token windows, shown by the zai-web extension
			// (it's consumed by web_search/web_fetch and other z.ai MCP clients,
			// not by model tokens, and is independent of the active model).
			if (l.type === "TIME_LIMIT") continue;
			const pct = Math.round(l.percentage ?? 0);
			const wH = (UNIT_HOURS[l.unit] ?? 0) * (l.number || 1);
			parts.push(windowPart(theme, pct, wH, l.nextResetTime - Date.now()));
		}
		return parts;
	},
};
