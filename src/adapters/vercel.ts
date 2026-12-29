/**
 * Vercel Token Pass adapter — allowance usage for the "vercel-ai-gateway"
 * provider, but only while a featured Token Pass model is active.
 *
 * Data comes from the AI Gateway credits endpoint:
 *
 *   GET {origin}/v1/credits   (Authorization: Bearer <AI_GATEWAY_API_KEY>)
 *
 *   {
 *     "balance": "5",
 *     "token_pass": {
 *       "granted": "5",                      // monthly allowance, USD (observed; not in the docs field list)
 *       "remaining": "4.87",                 // remaining allowance, USD (null if unreadable)
 *       "resets_at": "2027-01-29T08:00:00.000Z",   // end of the billing period
 *       "window": {                          // fixed 5h window on Token Pass ($5/month); null on Plus/legacy
 *         "limit": "1", "used": "0.13",      // 20% of the monthly grant
 *         "started_at": "…", "resets_at": "…"
 *       }
 *     },
 *     "total_used": "0.13"
 *   }
 *
 * Docs: https://vercel.com/docs/ai-gateway/token-pass and
 * https://vercel.com/docs/ai-gateway/sdks-and-apis/rest-api ("Check credit balance").
 *
 * Token Pass covers only feature-listed open-weight models; other models on
 * the same provider bill standard AI Gateway credits. The row therefore
 * activates only for those model IDs (the list is Vercel's, last updated
 * Dec 17, 2026 — update it when Vercel changes the featured set).
 */

import { windowPart } from "../format";
import type { PlanAdapter } from "../types";

// Featured Token Pass model IDs (creator/model, as pi's vercel-ai-gateway
// provider names them). Fast variants and non-featured models are excluded.
const TOKEN_PASS_MODELS = new Set([
	"moonshotai/kimi-k3",
	"moonshotai/kimi-k3.1-pro",
	"zai/glm-5.3",
	"zai/glm-5.3-flash",
	"zai/glm-5.4",
	"deepseek/deepseek-v4.1-flash",
	"deepseek/deepseek-v4.1-flash-1017",
	"deepseek/deepseek-v4.1-flash-1214",
	"amazon/ergo-1.0",
]);

interface TokenPassWindow {
	limit?: string | number; // max allowance in one 5h window, USD (20% of monthly grant)
	used?: string | number; // used in the current 5h window, USD
	started_at?: string | null;
	resets_at?: string | null;
}

export interface VercelTokenPass {
	granted?: string | number; // monthly allowance, USD
	remaining?: string | number | null; // remaining monthly allowance, USD
	resets_at?: string; // end of the billing period, ISO 8601
	window?: TokenPassWindow | null; // null on Token Pass Plus / legacy plans (no 5h window)
}

// The billing period is ~monthly; like z.ai's monthly window, pace projection
// approximates it as 30 days (720h). The first period can be prorated shorter.
const MONTH_H = 720;
const WINDOW_H = 5;

function toNum(v: unknown): number | undefined {
	if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
	if (typeof v === "string") {
		const n = Number(v);
		return Number.isFinite(n) ? n : undefined;
	}
	return undefined;
}

function endpointUrl(ctx: any): string {
	try {
		if (ctx.model?.baseUrl) return `${new URL(ctx.model.baseUrl).origin}/v1/credits`;
	} catch {
		/* ignore */
	}
	return "https://ai-gateway.vercel.sh/v1/credits";
}

export const vercelAdapter: PlanAdapter<VercelTokenPass> = {
	provider: "vercel-ai-gateway",
	label: "Token Pass",

	// Only featured models draw on the Token Pass allowance; hide the row on
	// the gateway's other models (which bill AI Gateway credits instead).
	matches(ctx: any): boolean {
		return TOKEN_PASS_MODELS.has(ctx.model?.id);
	},

	async fetch(ctx: any, _cached: VercelTokenPass | undefined, signal?: AbortSignal): Promise<VercelTokenPass | undefined> {
		const key = await ctx.modelRegistry.getApiKeyForProvider("vercel-ai-gateway");
		if (!key) return undefined;
		const res = await fetch(endpointUrl(ctx), {
			headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
			signal,
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const json: any = await res.json();
		// token_pass is null when the team has no active Token Pass — silent,
		// like a missing key: a gateway-only user has no plan to show.
		return json?.token_pass ?? undefined;
	},

	parts(ctx: any, cached: VercelTokenPass): string[] {
		const theme = ctx.ui.theme;
		const parts = [theme.fg("dim", "Token Pass")];

		// Shorter window first, like Kimi (5h before monthly). The 5h window
		// exists only on Token Pass ($5/mo); Plus and legacy plans have none.
		const w = cached.window;
		if (w) {
			const limit = toNum(w.limit);
			const used = toNum(w.used);
			if (limit !== undefined && limit > 0 && used !== undefined) {
				const pct = Math.round((used / limit) * 100);
				const resetMs = w.resets_at ? Date.parse(w.resets_at) - Date.now() : NaN;
				parts.push(windowPart(theme, pct, WINDOW_H, resetMs));
			}
		}

		// Monthly allowance: percentage used = (granted - remaining) / granted.
		const granted = toNum(cached.granted);
		const remaining = toNum(cached.remaining);
		if (granted !== undefined && granted > 0 && remaining !== undefined) {
			const pct = Math.round(((granted - remaining) / granted) * 100);
			const resetMs = cached.resets_at ? Date.parse(cached.resets_at) - Date.now() : NaN;
			parts.push(windowPart(theme, pct, MONTH_H, resetMs));
		}
		return parts;
	},
};
