/**
 * RouterPlus Pass adapter — monthly allowance usage for the "routerplus"
 * provider, only while the pass-covered model is active.
 *
 * Data comes from the gateway's T3 Code quota endpoint (authenticated with
 * the RouterPlus API key as a Bearer token):
 *
 *   GET {origin}/v1/usage/t3code
 *
 *   {
 *     "version": 1,
 *     "accounts": [{
 *       "id": "routerplus",
 *       "label": "RouterPlus (RouterPlus Pass)",
 *       "windows": [
 *         {
 *           "id": "pass",
 *           "kind": "monthly",
 *           "label": "Pass Plus, $259.89 left",
 *           "usedPercent": 0.04,
 *           "resetsAt": "2027-02-01T15:02:19.000Z"
 *         },
 *         {
 *           "id": "pass-first-day",
 *           "kind": "other",
 *           "label": "First 24 hours, $51.89 left",
 *           "usedPercent": 0.2,
 *           "resetsAt": "2027-01-02T15:02:19.000Z"
 *         }
 *       ]
 *     }]
 *   }
 *
 * `usedPercent` is 0–100. The plan tier (`Pass`, `Pass Plus` or `Pass Max`)
 * is the prefix of the `pass` window's display label before the comma; there
 * is no separate tier field, so an unrecognized label falls back to the
 * generic "RouterPlus Pass" name (including "Pass renewal not paid"). The
 * `pass-first-day` window is the 20% cap that applies during the first 24
 * hours after buying or upgrading a pass; it is absent after that. Keys
 * without balance visibility and keys with a routing policy do not get a
 * `pass` window, so they stay silent like no key.
 *
 * The pass covers one model — DeepSeek V4.1 Flash 1214 — while other models
 * and a key set to credit only bill prepaid credit instead. The row therefore
 * activates only on that model id, as with Vercel Token Pass.
 *
 * Docs: https://app.routerplus.com/docs/pricing ("RouterPlus Pass") and
 * https://app.routerplus.com/docs/api-usage ("GET /v1/usage/t3code").
 */

import { windowPart } from "../format";
import type { PlanAdapter } from "../types";

const PASS_MODEL = "deepseek/deepseek-v4.1-flash-1214";

// Monthly billing periods vary 28–31 days and the payload has only resetsAt,
// not a cycle start; approximate like Vercel's monthly window.
const MONTH_H = 720;
const FIRST_DAY_H = 24;

interface PassRow {
	pct: number;
	windowH: number;
	resetMs: number;
}

export interface RouterPlusPassCache {
	rows: PassRow[];
	plan?: string;
}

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
		if (ctx.model?.baseUrl) return `${new URL(ctx.model.baseUrl).origin}/v1/usage/t3code`;
	} catch {
		/* ignore */
	}
	return "https://api.routerplus.com/v1/usage/t3code";
}

/** Plan tier from the pass window label ("Pass Plus, $259.89 left" → "Pass Plus"). */
function passPlan(label: unknown): string | undefined {
	if (typeof label !== "string") return undefined;
	const prefix = label.split(",", 1)[0].trim();
	return /^Pass(?: Plus| Max)?$/.test(prefix) ? prefix : undefined;
}

function parsePayload(json: any): RouterPlusPassCache | undefined {
	if (!Array.isArray(json?.accounts)) throw new Error("unexpected response");
	const account = json.accounts.find((a: any) => a?.id === "routerplus") ?? json.accounts[0];
	if (!account) return undefined;
	const windows: any[] = Array.isArray(account.windows) ? account.windows : [];
	const passWindow = windows.find((w) => w?.id === "pass");
	// No pass window: no active pass (or a key that cannot see it) — silent.
	if (!passWindow) return undefined;

	const rows: PassRow[] = [];
	for (const [id, windowH] of [["pass-first-day", FIRST_DAY_H], ["pass", MONTH_H]] as const) {
		const w = windows.find((x) => x?.id === id);
		if (!w) continue;
		const used = toNum(w.usedPercent);
		if (used === undefined) {
			if (id === "pass") throw new Error("unexpected response");
			continue;
		}
		const resetMs = typeof w.resetsAt === "string" ? Date.parse(w.resetsAt) : NaN;
		rows.push({ pct: Math.round(used), windowH, resetMs });
	}
	return { rows, plan: passPlan(passWindow.label) };
}

export const routerplusAdapter: PlanAdapter<RouterPlusPassCache> = {
	provider: "routerplus",
	label: "RouterPlus Pass",

	// The pass covers only DeepSeek V4.1 Flash 1214; other RouterPlus models
	// bill prepaid credit.
	matches(ctx: any): boolean {
		return ctx.model?.id === PASS_MODEL;
	},

	async fetch(ctx: any, _cached: RouterPlusPassCache | undefined, signal?: AbortSignal): Promise<RouterPlusPassCache | undefined> {
		const key = await ctx.modelRegistry.getApiKeyForProvider("routerplus");
		if (!key) return undefined;
		const res = await fetch(endpointUrl(ctx), {
			headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
			signal,
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return parsePayload(await res.json());
	},

	parts(ctx: any, cached: RouterPlusPassCache): string[] {
		const theme = ctx.ui.theme;
		const label = cached.plan ? `RouterPlus ${cached.plan}` : "RouterPlus Pass";
		const parts = [theme.fg("dim", label)];
		for (const row of cached.rows) {
			parts.push(windowPart(theme, row.pct, row.windowH, row.resetMs - Date.now()));
		}
		return parts;
	},
};
