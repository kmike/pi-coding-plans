/**
 * Shared footer formatting for coding-plan usage rows: "reset in" tags, pace
 * projection, and traffic-light coloring. Both the z.ai and kimi extensions
 * had converged on identical logic; extracted here verbatim.
 */

/**
 * "42m" / "3h" / "6d" / "now" — or "" when there is no finite reset time.
 *
 * A freshly-reset window (0% used) sometimes comes back without a reset time;
 * the subtraction then yields NaN, which sails past the `<= 0` guard (NaN
 * comparisons are false) and renders as "NaNd". Guard it: no finite reset
 * time -> no tag.
 */
export function resetIn(ms: number): string {
	if (!Number.isFinite(ms)) return "";
	if (ms <= 0) return "now";
	const min = Math.round(ms / 60000);
	if (min < 60) return `${min}m`;
	const hr = Math.round(min / 60);
	if (hr < 48) return `${hr}h`;
	return `${Math.round(hr / 24)}d`;
}

/**
 * Projected-% threshold for the red band, by window length. Short windows
 * convert "over pace" into "locked out right now" fast, so red fires at a
 * lower projected % there; long windows give more time to course-correct, so
 * red requires a more extreme pace. Verified values:
 *   5h: 150 → ~1.7h lockout downtime before reset
 *   7d/30d: 200 → keeps a one-day burst (e.g. 25% on day 1 of a week)
 *           yellow rather than red — enough headroom to ease off.
 */
export function redThreshold(windowH: number): number {
	return windowH <= 5 ? 150 : 200;
}

/**
 * Color for a single limit. The two end bands are unconditional safe havens:
 * bottom 10% is always green (a fresh window / cold start can't scream red
 * from projection noise on tiny absolute usage), top 10% is always red. The
 * middle 80% is projection-based: red if the pace is unsustainable
 * (per-window threshold), yellow if merely trending toward the ceiling
 * (projected ≥ 90%), else green.
 */
export function limitColor(pct: number, projected: number, windowH: number): string {
	if (pct >= 90) return "error"; // red — top 10%, always
	if (pct < 10) return "success"; // green — bottom 10%, always (cold-start safe)
	if (projected >= redThreshold(windowH)) return "error"; // red — unsustainable pace
	if (projected >= 90) return "warning"; // yellow — on pace toward the ceiling
	return "success"; // green
}

/**
 * Pace projection: at the average rate kept since the window reset, what %
 * would we reach by reset? Falls back to pct when the window length or the
 * elapsed fraction can't be derived (unknown window unit, missing/NaN reset
 * time).
 */
export function projectedPct(pct: number, windowH: number, resetInMs: number): number {
	const resetH = resetInMs / 3_600_000;
	const elapsedFrac = windowH > 0 && resetH < windowH && windowH - resetH > 0 ? (windowH - resetH) / windowH : 1;
	return elapsedFrac > 0 ? pct / elapsedFrac : pct;
}

/** One quota window as a colored "42% 3h" segment (bold at ≥100%). */
export function windowPart(theme: any, pct: number, windowH: number, resetInMs: number): string {
	const projected = projectedPct(pct, windowH, resetInMs);
	const body = theme.fg(limitColor(pct, projected, windowH), pct >= 100 ? theme.bold(`${pct}%`) : `${pct}%`);
	const tag = resetIn(resetInMs);
	return tag ? body + theme.fg("dim", ` ${tag}`) : body;
}
