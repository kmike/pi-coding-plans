/**
 * OpenRouter adapter — remaining prepaid credit balance in USD for the
 * "openrouter" provider.
 *
 * Data comes from two OpenRouter endpoints, both authenticated with the
 * provider API key as a Bearer token:
 *
 *   GET {origin}/api/v1/credits  → { data: { total_credits, total_usage } }
 *   GET {origin}/api/v1/key      → { data: { effective_budget, limit_remaining, ... } }
 *
 * 1 credit = $1 USD; the account balance is total_credits - total_usage. The
 * key's own spend cap (or the tightest org budget, reported as
 * effective_budget.remaining_usd by /key) can block requests before the
 * account balance runs out, so the displayed remaining is the smaller of the
 * two. /credits returns 403 for keys without account-level visibility (for
 * example some organization member keys); in that case the key-scoped budget
 * from /key is used on its own.
 */

import type { PlanAdapter } from "../types";

export interface OpenRouterCache {
	remaining: number;
}

const num = (v: unknown): number | undefined =>
	typeof v === "number" && Number.isFinite(v) ? v : undefined;

function originFor(ctx: any): string {
	try {
		if (ctx.model?.baseUrl) return new URL(ctx.model.baseUrl).origin;
	} catch {
		/* ignore */
	}
	return "https://openrouter.ai";
}

async function getJson(url: string, key: string, signal?: AbortSignal): Promise<any> {
	const res = await fetch(url, {
		headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
		signal,
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return res.json();
}

/** Account balance from /credits: total purchased minus total used. */
function accountRemaining(json: any): number | undefined {
	const total = num(json?.data?.total_credits);
	const used = num(json?.data?.total_usage);
	return total !== undefined && used !== undefined ? total - used : undefined;
}

/** Tightest enforced key/org spend cap from /key, or undefined if uncapped. */
function keyRemaining(json: any): number | undefined {
	const data = json?.data;
	const effective = num(data?.effective_budget?.remaining_usd);
	if (effective !== undefined) return effective;
	return num(data?.limit_remaining);
}

function formatUsd(amount: number): string {
	const rounded = Math.round(amount * 100) / 100;
	return rounded < 0 ? `-$${Math.abs(rounded).toFixed(2)}` : `$${rounded.toFixed(2)}`;
}

export const openrouterAdapter: PlanAdapter<OpenRouterCache> = {
	provider: "openrouter",
	label: "OpenRouter",

	async fetch(ctx: any, _cached: OpenRouterCache | undefined, signal?: AbortSignal): Promise<OpenRouterCache | undefined> {
		const key = await ctx.modelRegistry.getApiKeyForProvider("openrouter");
		if (!key) return undefined;
		const origin = originFor(ctx);
		const [creditsRes, keyRes] = await Promise.allSettled([
			getJson(`${origin}/api/v1/credits`, key, signal),
			getJson(`${origin}/api/v1/key`, key, signal),
		]);
		// Aborted by stop()/rebind — let the runtime ignore it.
		for (const r of [creditsRes, keyRes]) {
			if (r.status === "rejected" && (r.reason as any)?.name === "AbortError") throw r.reason;
		}

		const account = creditsRes.status === "fulfilled" ? accountRemaining(creditsRes.value) : undefined;
		const cap = keyRes.status === "fulfilled" ? keyRemaining(keyRes.value) : undefined;
		if (account !== undefined && cap !== undefined) return { remaining: Math.min(account, cap) };
		if (account !== undefined) return { remaining: account };
		if (cap !== undefined) return { remaining: cap };
		if (creditsRes.status === "rejected") throw creditsRes.reason;
		throw new Error("unexpected response");
	},

	parts(ctx: any, cached: OpenRouterCache): string[] {
		const theme = ctx.ui.theme;
		const color = cached.remaining <= 0 ? "error" : cached.remaining < 5 ? "warning" : "success";
		return [theme.fg("dim", "OpenRouter"), theme.fg(color, formatUsd(cached.remaining))];
	},
};
