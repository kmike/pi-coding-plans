/**
 * A usage adapter: knows how to fetch one provider's quota or balance and
 * render it as footer row parts. The runtime in index.ts owns the lifecycle
 * (activation, polling, stale-ctx guards) — an adapter is just these members.
 *
 * Adding support for another provider = a new adapter module in
 * src/adapters/ implementing this interface + one line in index.ts.
 */
export interface PlanAdapter<C> {
	/** pi provider id this plan activates on (matches ctx.model.provider). */
	provider: string;
	/**
	 * Label prefix — starts the error line (`label ${err}`) and the dim
	 * first-fetch placeholder (`label …`).
	 */
	label: string;
	/**
	 * Optional gate on the active model: return false when the provider's
	 * active model is not covered by this plan (default: all models). E.g.
	 * Vercel Token Pass covers only featured models on the gateway, while
	 * other gateway models bill standard AI Gateway credits.
	 */
	matches?(ctx: any): boolean;
	/**
	 * Fetch current usage. `cached` is this adapter's previous value, so
	 * slow-changing auxiliary data can ride along instead of being refetched
	 * (e.g. kimi's /me plan name).
	 *
	 * Return undefined to show nothing (e.g. no API key configured — a plan
	 * the user doesn't have must be silent). Throw to show an error.
	 */
	fetch(ctx: any, cached: C | undefined, signal?: AbortSignal): Promise<C | undefined>;
	/**
	 * Theme-colored footer segments for this plan, joined by the runtime with
	 * " · ". No leading/trailing separators — see the layout note in index.ts.
	 */
	parts(ctx: any, cached: C): string[];
}

/**
 * Result of one quota refresh. A stale result can carry a completed response
 * that was not committed because a newer request owns the cache.
 */
export type RefreshResult<C> =
	| { status: "ok"; value: C | undefined }
	| { status: "error"; error: string }
	| { status: "stale"; value?: C | undefined; fetchedAt?: number }
	| { status: "inactive" | "aborted" };
