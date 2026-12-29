/**
 * z.ai GLM Coding Plan adapter — quota usage (the 5h/7d prompt windows)
 * for the z.ai (global) provider.
 *
 * Data comes from z.ai's monitor endpoint (captured from a browser HAR of the
 * z.ai dashboard):
 *
 *   GET {host}/api/monitor/usage/quota/limit   (Authorization: Bearer <ZAI_API_KEY>)
 *
 * Handles both legacy TOKENS_LIMIT rows (V1/V2) and V3 CREDIT_LIMIT rows
 * (`usage` cap, `currentValue` spent, `remaining` left). V3 also charges MCP
 * tool calls against the shared credit windows; those rows render here, and
 * the optional credit reserve (src/zai-reserve.ts) can stop model usage early
 * to keep credits for the tools.
 *
 * The monthly MCP-call budget (TIME_LIMIT entries) is deliberately skipped —
 * it's consumed by web_search/web_fetch, independent of the active model and
 * of these token budgets, and is shown by the zai-web extension instead.
 *
 * The plan generation (V1/V2/V3) comes from a second endpoint:
 *
 *   GET {host}/api/biz/subscription/list   (Authorization: Bearer <ZAI_API_KEY>)
 *
 *   data[] entries carry `status` ("VALID"), `version` ("V2", "V3", …), and
 *   `inCurrentPeriod`. When migration leaves several VALID subscriptions on
 *   an account, only current-period entries are considered; an ambiguous
 *   selection produces no tag. The quota endpoint's `level` is only the tier
 *   (lite/pro/max), and its window types do not identify an exact generation.
 *   The subscription lookup is best-effort and cached for five minutes: on
 *   failure the quota row still renders, without guessing a version.
 */

import { windowPart } from "../format";
import type { PlanAdapter } from "../types";
import { isWeeklyCreditLimit, reserveHit, zaiWindowHours } from "../zai-reserve";

// --- GLM Coding Plan peak hours (plan-agnostic window indicator) -------------
// During Mon–Fri 14:00–18:00 Singapore Standard Time (UTC+8) GLM Coding Plan
// quota burns faster than off-peak — but the exact rate depends on plan
// generation and model (Legacy V2 / Team: 3× for GLM-5.2 / GLM-5-Turbo, 1× for
// the rest; new credits plan: 1× peak, 0.5× off-peak for every model). The plan
// generation is shown in the label, but the exact multiplier still varies by
// model, so rather than hardcode one rate we show a plan-agnostic "peak" tag
// during the window and leave the number unspecified — correct out of the box
// for every plan, with no owner-specific assumptions. The tag is warning-colored,
// NOT dim like the kimi adapter's peak tag: kimi's peak is only a 429-overload
// hint with no quota effect, whereas z.ai's peak window genuinely consumes quota
// faster.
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

// --- quota rows --------------------------------------------------------------
// Each limits[] entry carries `unit` (an enum) and `number` (the multiplier).
// Window length is mapped by zaiWindowHours. Verified against the live
// /api/monitor/usage/quota/limit payload (2026-06-30):
//   TIME_LIMIT   unit=5 number=1 → 720h ≈ 30d  (monthly MCP-call budget)
//   TOKENS_LIMIT unit=3 number=5 → 5h         (5-hour prompt quota, V1/V2)
//   TOKENS_LIMIT unit=6 number=1 → 168h = 7d  (weekly prompt quota, V1/V2)
// V3 plans report CREDIT_LIMIT rows where `usage` is the window credit cap,
// `currentValue` the credits spent and `remaining` the credits left.
// 4 (day) is inferred, not yet observed.
export interface ZaiLimit {
	type: "TIME_LIMIT" | "TOKENS_LIMIT" | "CREDIT_LIMIT" | string;
	unit: number;
	number: number;
	usage?: number; // quota size (credits on V3, calls on TIME_LIMIT)
	currentValue?: number; // used so far
	remaining?: number; // credits left (V3 CREDIT_LIMIT)
	percentage: number;
	nextResetTime: number; // epoch ms
}

interface ZaiSubscription {
	status?: string;
	version?: string;
	inCurrentPeriod?: boolean;
}

export interface ZaiQuota {
	limits: ZaiLimit[];
	level: string;
	/** Plan generation tag: V1, V2, V3, … (absent when the current plan is ambiguous). */
	version?: string;
	/** Epoch ms of the last successful subscription lookup, including one with no tag. */
	versionCheckedAt?: number;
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

const VERSION_TTL_MS = 5 * 60_000;

function subscriptionVersion(s: ZaiSubscription): string | undefined {
	const version = typeof s?.version === "string" ? s.version.trim().toUpperCase() : "";
	return /^V\d+$/.test(version) ? version : undefined;
}

/**
 * Version of the current VALID subscription(s). A single VALID entry is enough
 * when the payload predates inCurrentPeriod; overlapping entries require a
 * current-period marker and must agree on the version. Otherwise return nothing
 * rather than attach another plan's generation to the quota row.
 */
function selectSubscriptionVersion(subs: ZaiSubscription[]): string | undefined {
	const valid = subs.filter((s) => String(s?.status ?? "").trim().toUpperCase() === "VALID");
	const current = valid.filter((s) => s.inCurrentPeriod === true);
	const selected = current.length > 0 ? current : valid.length === 1 && valid[0].inCurrentPeriod !== false ? valid : [];
	if (selected.length === 0) return undefined;
	const first = subscriptionVersion(selected[0]);
	if (!first || selected.some((s) => subscriptionVersion(s) !== first)) return undefined;
	return first;
}

/** Throws on request/envelope failure so the caller does not cache a failed lookup. */
async function fetchSubscriptionVersion(host: string, key: string, signal?: AbortSignal): Promise<string | undefined> {
	const res = await fetch(`${host}/api/biz/subscription/list`, {
		headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
		signal,
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const json: any = await res.json();
	if (!json?.success && json?.code !== 200) throw new Error(json?.msg || "request failed");
	const subs: ZaiSubscription[] = Array.isArray(json?.data) ? json.data : [];
	return selectSubscriptionVersion(subs);
}

/**
 * @param getWeeklyCredits current weekly credit reserve floor (0 = off); read
 *   at render time so a /zai-reserve change repaints the tag immediately.
 */
export function createZaiAdapter(getWeeklyCredits: () => number = () => 0): PlanAdapter<ZaiQuota> {
	return {
		provider: "zai",
		label: "zai",

		async fetch(ctx: any, cached: ZaiQuota | undefined, signal?: AbortSignal): Promise<ZaiQuota | undefined> {
			const key = await ctx.modelRegistry.getApiKeyForProvider("zai");
			if (!key) return undefined;
			const host = hostFor(ctx.model);
			const headers = { Authorization: `Bearer ${key}`, Accept: "application/json" };
			// Quota always refreshes. The slow-changing subscription lookup is reused
			// for five minutes after any successful response (even one with no tag).
			// Failures are not cached and omit the tag rather than guessing it from
			// quota window types; they must not take down the quota row.
			const versionCheckedAt = cached?.versionCheckedAt;
			const versionLookup = versionCheckedAt !== undefined && Date.now() - versionCheckedAt < VERSION_TTL_MS
				? Promise.resolve({ version: cached?.version, checkedAt: versionCheckedAt })
				: fetchSubscriptionVersion(host, key, signal)
					.then((version) => ({ version, checkedAt: Date.now() }))
					.catch(() => undefined);
			const [res, lookup] = await Promise.all([
				fetch(`${host}/api/monitor/usage/quota/limit`, { headers, signal }),
				versionLookup,
			]);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const json: any = await res.json();
			if (!json?.success && json?.code !== 200) throw new Error(json?.msg || "request failed");
			const limits: ZaiLimit[] = json.data?.limits ?? [];
			return {
				limits,
				level: json.data?.level ?? "",
				version: lookup?.version,
				versionCheckedAt: lookup?.checkedAt,
			};
		},

		parts(ctx: any, cached: ZaiQuota): string[] {
			const theme = ctx.ui.theme;
			const parts = [
				theme.fg("dim", `zai${cached.level ? ` ${cap(cached.level)}` : ""}${cached.version ? ` ${cached.version}` : ""}`),
			];
			// Plan-agnostic peak-window indicator (see isPeakHours). Warning-colored,
			// not dim like kimi's peak tag: z.ai's peak window genuinely burns quota
			// faster (Legacy V2: 3× on advanced models; new plan: 1× vs 0.5× off-peak),
			// unlike kimi's which is only a 429-overload hint with no quota effect. No
			// rate number — the multiplier is plan-dependent and not API-exposed.
			if (isPeakHours(new Date())) parts.push(theme.fg("warning", "peak"));
			const reserve = getWeeklyCredits();
			if (reserve > 0 && cached.limits.some(isWeeklyCreditLimit)) {
				const hit = reserveHit(cached, reserve);
				parts.push(theme.fg(hit ? "warning" : "dim", `reserve ${Math.round(reserve)}`));
			}
			for (const l of cached.limits) {
				// The TIME_LIMIT entry is the monthly MCP-call budget — a separate
				// budget from these token windows, shown by the zai-web extension
				// (it's consumed by web_search/web_fetch and other z.ai MCP clients,
				// not by model tokens, and is independent of the active model).
				if (l.type === "TIME_LIMIT") continue;
				const pct = Math.round(l.percentage ?? 0);
				const wH = zaiWindowHours(l);
				parts.push(windowPart(theme, pct, wH, l.nextResetTime - Date.now()));
			}
			return parts;
		},
	};
}

/** Default adapter with no reserve (kept for importers outside index.ts). */
export const zaiAdapter = createZaiAdapter();
