// pi-coding-plans extension tests
//
// Run with:  npm test      (or: node test/run.mjs)
//
// What this does:
//  1. Typechecks index.ts + src/ with tsc --noEmit (installs typescript on
//     first run), resolving the type-only `import type { ExtensionAPI }`
//     against the installed pi-coding-agent.
//  2. Loads the extension with jiti — the same loader pi itself uses — so
//     tests exercise exactly what runs in production, including the relative
//     TS imports into src/.
//  3. Drives the footer-status lifecycle (session_start / model_select /
//     agent_end / session_shutdown) against a mocked fetch and asserts on the
//     setStatus calls — including the stale-ctx regression that used to crash
//     the host with an unhandled rejection.
//
// No network is hit: the /api/monitor/usage/quota/limit +
// /api/biz/subscription/list (z.ai), /coding/v1/usages + /coding/v1/me (Kimi),
// /inference/go/v1/usage (OpenCode Go), /api/v1/credits + /api/v1/key
// (OpenRouter), and /v1/credits (Vercel) responses are faked.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve as pathResolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const EXT_DIR = pathResolve(new URL(".", import.meta.url).pathname, "..");
const PI_ROOT = findPiRoot();

// ─── bootstrap: find pi, typecheck, load via jiti ────────────────────────────
function findPiRoot() {
	try {
		// pi is ESM-only and its exports map exposes neither "./package.json"
		// nor a require entry, so resolve the ESM entry and walk up to its root.
		let dir = pathResolve(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")), "..");
		for (;;) {
			const pkg = join(dir, "package.json");
			if (existsSync(pkg)) {
				try {
					if (JSON.parse(readFileSync(pkg, "utf8")).name === "@earendil-works/pi-coding-agent") return dir;
				} catch { /* keep walking */ }
			}
			const parent = pathResolve(dir, "..");
			if (parent === dir) break;
			dir = parent;
		}
	} catch { /* fall through */ }
	// pi's managed install keeps the current release under ~/.pi/agent/install.
	try {
		const installRoot = process.env.PI_MANAGED_INSTALL_ROOT || join(homedir(), ".pi", "agent", "install");
		const version = readFileSync(join(installRoot, "current-version"), "utf8").trim();
		const managed = join(installRoot, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent");
		if (version && existsSync(managed)) return managed;
	} catch { /* fall through */ }
	for (const guess of [
		"/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent",
		"/usr/local/lib/node_modules/@earendil-works/pi-coding-agent",
	]) {
		if (existsSync(guess)) return guess;
	}
	throw new Error("Could not locate @earendil-works/pi-coding-agent. Is pi installed?");
}

function ensureTypescript(buildDir) {
	const localTsc = join(buildDir, "node_modules", ".bin", "tsc");
	if (existsSync(localTsc)) return;
	const which = spawnSync(process.platform === "win32" ? "where" : "which", ["tsc"]);
	if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
	const r = spawnSync("npm", ["install", "--no-audit", "--no-fund", "--prefix", buildDir, "typescript@5"], { stdio: "inherit" });
	if (r.status !== 0) throw new Error("Failed to install typescript for the test build.");
}

function typecheck() {
	const buildDir = join(tmpdir(), `coding-plans-tc-${process.pid}`);
	rmSync(buildDir, { recursive: true, force: true });

	// 1. Ensure typescript FIRST: a `npm install --prefix buildDir` reconciles
	//    node_modules and would delete any symlinks we add, so it must run before
	//    we link the type-only import below.
	const tscBin = ensureTypescript(buildDir);
	mkdirSync(join(buildDir, "node_modules", "@earendil-works"), { recursive: true });

	// 2. Symlink the type-only import target so tsc can resolve the types. (No
	//    runtime symlink is needed — jiti erases the import type.)
	symlinkSync(PI_ROOT, join(buildDir, "node_modules", "@earendil-works", "pi-coding-agent"), "dir");

	// 3. Copy sources + typecheck.
	cpSync(join(EXT_DIR, "index.ts"), join(buildDir, "index.ts"));
	cpSync(join(EXT_DIR, "src"), join(buildDir, "src"), { recursive: true });
	const tsc = typeof tscBin === "string" ? tscBin : join(buildDir, "node_modules", ".bin", "tsc");
	const r = spawnSync(
		tsc,
		["--noEmit", "--target", "ES2022", "--module", "ESNext", "--moduleResolution", "Bundler", "--strict",
		 "--skipLibCheck", "--lib", "ES2022,DOM,DOM.Iterable", join(buildDir, "index.ts")],
		{ encoding: "utf8" },
	);
	rmSync(buildDir, { recursive: true, force: true });
	if (r.status !== 0) {
		console.error(r.stdout, r.stderr);
		throw new Error("tsc typecheck failed");
	}
}

// Shorten the agent_end→refresh debounce so the lifecycle/stale-ctx tests can
// exercise it without waiting 3s. Read by index.ts at module load.
process.env.PI_CODING_PLANS_DEBOUNCE_MS = "10";
// Redirect auto-escalation state persistence to a temp file.
const stateFile = join(tmpdir(), `coding-plans-state-${process.pid}.json`);
process.env.KIMI_STATE_FILE = stateFile;

typecheck();

// Load through jiti — the same loader pi uses (dist/core/extensions/loader.js).
// jiti resolves the extensionless relative TS imports into src/ and erases the
// type-only pi-coding-agent import, so no module shims are needed.
const req = createRequire(join(PI_ROOT, "package.json"));
const { createJiti } = await import(pathToFileURL(req.resolve("jiti")).href);
const jiti = createJiti(import.meta.url, { fsCache: false });
const ext = await jiti.import(join(EXT_DIR, "index.ts"), { default: true });
const zaiMod = await jiti.import(join(EXT_DIR, "src", "adapters", "zai.ts"));
const goMod = await jiti.import(join(EXT_DIR, "src", "adapters", "opencode-go.ts"));

// ─── tiny test harness ───────────────────────────────────────────────────────
let passed = 0, failed = 0;
const failures = [];
function ok(cond, label) {
	if (cond) { passed++; }
	else { failed++; failures.push(label); console.log(`  ✗ ${label}`); }
}
const group = async (name, fn) => { console.log(`\n— ${name} —`); await fn(); };

// ─── helpers shared by the lifecycle tests ───────────────────────────────────
/** Tag-style theme so assertions can read the text back out. */
const theme = { fg: (name, s) => `<${name}>${s}</>`, bold: (s) => `*${s}*` };

const fakePi = () => {
	const handlers = new Map();
	const commands = new Map();
	const pi = {
		on: (event, handler) => {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(handler);
		},
		setModel: async (m) => { pi.setModelCalls.push(m); return pi.setModelResult; },
		setModelCalls: [],
		setModelResult: true,
		registerCommand: (name, def) => commands.set(name, def),
	};
	const fire = async (event, data, ctx) => {
		for (const h of (handlers.get(event) ?? [])) await h(data, ctx);
	};
	// Like fire, but returns handler results (for events with return values).
	const fireRet = async (event, data, ctx) => {
		const out = [];
		for (const h of (handlers.get(event) ?? [])) out.push(await h(data, ctx));
		return out;
	};
	return { pi, fire, fireRet, commands };
};

// Mock ctx whose active model is configurable. statuses[] captures setStatus
// calls. opts.kimiKey / opts.zaiKey / opts.opencodeGoKey / opts.openrouterKey /
// opts.vercelKey control which providers have an API key (default: kimi only,
// so the others stay silent in kimi-focused groups; the adapters are quiet on
// a missing key). opts.entries: number of message entries in the session
// (0 = fresh, drives auto-downgrade). opts.extraEntries: extra entries to
// append (e.g. a compaction marker). opts.scopedModels: scoped model list.
// The mock mirrors pi's real session shape: EVERY session — including a
// fresh one — already contains model_change + thinking_level_change meta
// entries (sdk.js appends them at creation so they survive resume).
const usageCtx = (provider = "kimi-coding", modelId = "k3", opts = {}) => {
	const { entries = 0, scopedModels = [], extraEntries = [], kimiKey = "KEY", zaiKey = undefined, opencodeGoKey = undefined, openrouterKey = undefined, vercelKey = undefined } = opts;
	const s = [];
	const notifications = [];
	const baseUrl =
		provider === "kimi-coding" ? "https://api.kimi.com/coding"
		: provider === "zai" ? "https://api.z.ai/api/coding/paas/v4"
		: provider === "opencode-go" ? "https://opencode.ai/inference/go/openai/v1"
		: provider === "openrouter" ? "https://openrouter.ai/api/v1"
		: provider === "vercel-ai-gateway" ? "https://ai-gateway.vercel.sh"
		: "https://example.invalid/v1";
	const ctx = {
		ui: {
			theme,
			setStatus: (key, text) => s.push({ key, text }),
			notify: (message, level) => notifications.push({ message, level }),
		},
		hasUI: true,
		modelRegistry: {
			getApiKeyForProvider: async (p) =>
				p === "kimi-coding" ? kimiKey
					: p === "zai" ? zaiKey
						: p === "opencode-go" ? opencodeGoKey
							: p === "openrouter" ? openrouterKey
								: p === "vercel-ai-gateway" ? vercelKey
									: undefined,
			find: (p, id) =>
				p === "kimi-coding" && id === "k3"
					? { provider: p, id, contextWindow: 1048576 }
					: p === "kimi-coding" && id === "k3-256k"
						? { provider: p, id, contextWindow: 262144 }
						: undefined,
		},
		model: { provider, id: modelId, baseUrl },
		sessionManager: {
			getEntries: () => [
				{ type: "model_change" },
				{ type: "thinking_level_change" },
				...new Array(entries).fill({ type: "message" }),
				...extraEntries,
			],
		},
		scopedModels,
	};
	return { ctx, statuses: s, notifications };
};

// /kimi-auto is registered lazily at session_start once a kimi key resolves.
// Drive that with a non-kimi active model: the kimi key still resolves
// (registration is key-based, not model-based) and the zai adapter stays
// silent (no zai key in this ctx) — so no fetch mock is needed.
const registerAutoCmd = async (inst) => {
	const { ctx } = usageCtx("zai", "glm-5.2");
	await inst.fire("session_start", { reason: "reload" }, ctx);
};

const iso = (msFromNow) => new Date(Date.now() + msFromNow).toISOString();
const jsonResponse = (payload) => ({
	ok: true,
	status: 200,
	headers: new Headers({ "content-type": "application/json" }),
	json: async () => payload,
});
// Canonical kimi payload: weekly summary (no window) at 1%, a 5h window at
// 3% — shape mirrored from the live endpoint. Plan name comes from /me.
const kimiPayload = ({ weeklyUsed = "1", fiveHUsed = "3", fiveHReset = true } = {}) => ({
	usage: { limit: "100", used: weeklyUsed, resetTime: iso(7 * 24 * 3600 * 1000) },
	limits: [
		{
			window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
			detail: { limit: "100", used: fiveHUsed, ...(fiveHReset ? { resetTime: iso(3 * 3600 * 1000) } : {}) },
		},
	],
});
// A z.ai 5h prompt-quota window at 42%, resetting 3h from now.
const tokenLimit = (pct, resetMsFromNow, type = "TOKENS_LIMIT", unit = 3, number = 5) => ({
	type, unit, number, percentage: pct, nextResetTime: Date.now() + resetMsFromNow,
});
const zaiPayload = (limits, level = "pro") => ({ success: true, code: 200, data: { level, limits } });
// Subscription list: one VALID plan with a generation tag (V2 legacy shape).
const zaiSubscription = (version = "V2", status = "VALID") => ({ success: true, code: 200, data: [{ status, version }] });
// OpenCode Go usage payload: 5h / weekly / monthly meters, shape mirrored from
// the live /inference/go/v1/usage endpoint.
const goPayload = ({ rolling = 30, weekly = 50, monthly = 60 } = {}) => ({
	usage: {
		rolling: { status: "ok", percent: rolling, resetsAt: iso(5 * 3600 * 1000) },
		weekly: { status: "ok", percent: weekly, resetsAt: iso(7 * 24 * 3600 * 1000) },
		monthly: { status: "ok", percent: monthly, resetsAt: iso(20 * 24 * 3600 * 1000) },
	},
});

// AI Gateway /v1/credits payload with an active $5 Token Pass: monthly
// allowance 3% used (granted $5, remaining $4.85), 5h window 20% used
// (limit $1, used $0.2), resetting 3h from now.
const creditsPayload = (
	{
		granted = "5",
		remaining = "4.85",
		resetMsFromNow = 30 * 24 * 3600 * 1000,
		window = { limit: "1", used: "0.2", started_at: iso(-2 * 3600 * 1000), resets_at: iso(3 * 3600 * 1000) },
	} = {},
) => ({
	balance: "5",
	token_pass: { granted, remaining, resets_at: iso(resetMsFromNow), window },
	total_used: "0.15",
});

// Fetch router covering all endpoints. counters include usages, me, zai, sub,
// go, credits, key, and vercel.
const fetchRouter = ({
	counters,
	kimi = kimiPayload(),
	zaiLimits = [tokenLimit(42, 3 * 3600 * 1000)],
	zaiSubs = zaiSubscription(),
	subFails = false,
	meFails = false,
	go = goPayload(),
	goStatus = 200,
	goBody = undefined,
	credits = { total_credits: 100.5, total_usage: 25.75 },
	keyInfo = { limit: null, limit_remaining: null, effective_budget: null },
	creditsStatus = 200,
	vercel = creditsPayload(),
} = {}) =>
	async (url) => {
		const u = String(url);
		// Exact host: OpenRouter's /api/v1/credits also ends in /v1/credits.
		if (u === "https://ai-gateway.vercel.sh/v1/credits") {
			if (counters) counters.vercel = (counters.vercel ?? 0) + 1;
			return jsonResponse(vercel);
		}
		if (u.endsWith("/coding/v1/usages")) {
			if (counters) counters.usages++;
			return jsonResponse(kimi);
		}
		if (u.endsWith("/coding/v1/me")) {
			if (counters) counters.me++;
			return meFails
				? { ok: false, status: 500, headers: new Headers(), text: async () => "" }
				: jsonResponse({ user_level_name: "Allegretto" });
		}
		if (u.endsWith("/api/monitor/usage/quota/limit")) {
			if (counters) counters.zai++;
			return jsonResponse(zaiPayload(zaiLimits));
		}
		if (u.endsWith("/api/biz/subscription/list")) {
			if (counters) counters.sub = (counters.sub ?? 0) + 1;
			return subFails
				? { ok: false, status: 500, headers: new Headers(), text: async () => "" }
				: jsonResponse(zaiSubs);
		}
		if (u.endsWith("/inference/go/v1/usage") || u.endsWith("/zen/go/v1/usage")) {
			if (counters) counters.go = (counters.go ?? 0) + 1;
			if (goStatus !== 200) {
				return { ok: false, status: goStatus, headers: new Headers({ "content-type": "application/json" }), json: async () => goBody ?? {} };
			}
			return jsonResponse(go);
		}
		if (u.endsWith("/api/v1/credits")) {
			if (counters) counters.credits++;
			return creditsStatus === 200
				? jsonResponse({ data: credits })
				: { ok: false, status: creditsStatus, headers: new Headers(), text: async () => "" };
		}
		if (u.endsWith("/api/v1/key")) {
			if (counters) counters.key++;
			return jsonResponse({ data: keyInfo });
		}
		return { ok: false, status: 404, headers: new Headers(), text: async () => "" };
	};

// ═══ z.ai adapter ════════════════════════════════════════════════════════════

// ─── 0. isPeakHours: plan-agnostic Mon–Fri 14:00–18:00 SGT (06:00–10:00 UTC) ─
await group("zai peak hours window", () => {
	const D = (y, m, d, h, mi = 0) => new Date(Date.UTC(y, m - 1, d, h, mi));
	// 2026-08-03 = Monday, 2026-08-08 = Saturday, 2026-08-09 = Sunday.
	ok(zaiMod.isPeakHours(D(2026, 8, 3, 7, 0)) === true, "Mon 07:00 UTC (15:00 SGT) → in window");
	ok(zaiMod.isPeakHours(D(2026, 8, 3, 6, 0)) === true, "boundary start 06:00 UTC inclusive → in window");
	ok(zaiMod.isPeakHours(D(2026, 8, 3, 9, 59)) === true, "just before end 09:59 UTC → in window");
	ok(zaiMod.isPeakHours(D(2026, 8, 3, 10, 0)) === false, "boundary end 10:00 UTC exclusive → off-peak");
	ok(zaiMod.isPeakHours(D(2026, 8, 3, 5, 59)) === false, "Mon before window → off-peak");
	ok(zaiMod.isPeakHours(D(2026, 8, 3, 10, 1)) === false, "Mon after window → off-peak");
	ok(zaiMod.isPeakHours(D(2026, 8, 8, 7, 0)) === false, "Sat 07:00 UTC (weekend) → off-peak");
	ok(zaiMod.isPeakHours(D(2026, 8, 9, 7, 0)) === false, "Sun 07:00 UTC (weekend) → off-peak");
});

// ═══ OpenCode Go adapter ═════════════════════════════════════════════════════

// ─── 0b. DeepSeek peak window: Mon–Fri 01:00–04:00 and 06:00–10:00 UTC ─────
await group("opencode-go DeepSeek peak hours window", () => {
	const D = (y, m, d, h, mi = 0) => new Date(Date.UTC(y, m - 1, d, h, mi));
	// 2026-08-03 = Monday, 2026-08-08 = Saturday, 2026-08-09 = Sunday.
	ok(goMod.isDeepSeekPeakHours(D(2026, 8, 3, 0, 59)) === false, "Mon 00:59 UTC → off-peak");
	ok(goMod.isDeepSeekPeakHours(D(2026, 8, 3, 1, 0)) === true, "boundary start 01:00 UTC inclusive → peak");
	ok(goMod.isDeepSeekPeakHours(D(2026, 8, 3, 3, 59)) === true, "just before end 03:59 UTC → peak");
	ok(goMod.isDeepSeekPeakHours(D(2026, 8, 3, 4, 0)) === false, "boundary end 04:00 UTC exclusive → off-peak");
	ok(goMod.isDeepSeekPeakHours(D(2026, 8, 3, 5, 59)) === false, "Mon between windows → off-peak");
	ok(goMod.isDeepSeekPeakHours(D(2026, 8, 3, 6, 0)) === true, "boundary start 06:00 UTC inclusive → peak");
	ok(goMod.isDeepSeekPeakHours(D(2026, 8, 3, 9, 59)) === true, "just before end 09:59 UTC → peak");
	ok(goMod.isDeepSeekPeakHours(D(2026, 8, 3, 10, 0)) === false, "boundary end 10:00 UTC exclusive → off-peak");
	ok(goMod.isDeepSeekPeakHours(D(2026, 8, 8, 2, 0)) === false, "Sat 02:00 UTC (weekend) → off-peak");
	ok(goMod.isDeepSeekPeakHours(D(2026, 8, 9, 7, 0)) === false, "Sun 07:00 UTC (weekend) → off-peak");
});

// ─── 0c. peak tag appears only on DeepSeek models during the peak window ──
await group("opencode-go peak tag is DeepSeek-only and time-gated", () => {
	const quota = {
		rows: [
			{ pct: 30, windowH: 5, resetMs: Date.now() + 3 * 3600 * 1000 },
			{ pct: 50, windowH: 168, resetMs: Date.now() + 4 * 24 * 3600 * 1000 },
			{ pct: 60, windowH: 730, resetMs: Date.now() + 20 * 24 * 3600 * 1000 },
		],
	};
	const partsAt = (iso, modelId) => {
		const RealDate = globalThis.Date;
		class FixedDate extends RealDate {
			constructor(...args) {
				if (args.length === 0) super(iso);
				else super(...args);
			}
		}
		globalThis.Date = FixedDate;
		try {
			const { ctx } = usageCtx("opencode-go", modelId, { opencodeGoKey: "GO" });
			return goMod.opencodeGoAdapter.parts(ctx, quota);
		} finally {
			globalThis.Date = RealDate;
		}
	};
	const hasPeak = (parts) => parts.some((p) => p.includes("<warning>peak</>"));

	ok(hasPeak(partsAt("2026-08-03T02:00:00Z", "deepseek-v4.1-flash")), "Mon 02:00 UTC + deepseek-v4.1-flash → peak tag");
	ok(hasPeak(partsAt("2026-08-03T07:00:00Z", "deepseek-v4-pro")), "Mon 07:00 UTC + deepseek-v4-pro → peak tag");
	ok(hasPeak(partsAt("2026-08-03T08:30:00Z", "deepseek-v4.1-flash-fast")), "Mon 08:30 UTC + deepseek-v4.1-flash-fast → peak tag");
	ok(!hasPeak(partsAt("2026-08-03T02:00:00Z", "glm-5.3")), "Mon 02:00 UTC + non-DeepSeek model → no peak tag");
	ok(!hasPeak(partsAt("2026-08-03T04:30:00Z", "deepseek-v4.1-flash")), "Mon 04:30 UTC + DeepSeek → no peak tag");
	ok(!hasPeak(partsAt("2026-08-08T02:00:00Z", "deepseek-v4.1-flash")), "Sat 02:00 UTC + DeepSeek → no peak tag");
	ok(!hasPeak(partsAt("2026-08-03T02:00:00Z", "kimi-k3")), "Mon 02:00 UTC + kimi-k3 → no peak tag");
});

// ─── 0d. opencode-go lifecycle: usage meters render, shutdown clears ──────
await group("opencode-go usage status lifecycle", async () => {
	let inst = fakePi();
	ext(inst.pi);
	let { ctx, statuses } = usageCtx("opencode-go", "deepseek-v4.1-flash", { opencodeGoKey: "GO" });
	const qf = { usages: 0, me: 0, zai: 0, go: 0 };
	globalThis.fetch = fetchRouter({ counters: qf, go: goPayload({ rolling: 30, weekly: 50, monthly: 60 }) });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.go === 1, `session_start fetches Go usage once (got ${qf.go})`);
	ok(qf.usages === 0 && qf.me === 0 && qf.zai === 0, `other plan endpoints untouched (got ${JSON.stringify(qf)})`);
	const last = statuses[statuses.length - 1];
	ok(last && last.key === "coding-plans" && /OpenCode Go/.test(last.text), `renders OpenCode Go label (got ${JSON.stringify(last)})`);
	ok(last && /30%/.test(last.text) && /50%/.test(last.text) && /60%/.test(last.text), `renders rolling/weekly/monthly percentages (got ${JSON.stringify(last)})`);
	ok(last && /30%.*5h/.test(last.text) && /50%.*7d/.test(last.text) && /60%.*20d/.test(last.text), `renders window reset tags (got ${JSON.stringify(last)})`);

	const before = qf.go;
	statuses.length = 0;
	await inst.fire("session_shutdown", {}, ctx);
	const cleared = statuses[statuses.length - 1];
	ok(cleared && cleared.key === "coding-plans" && cleared.text === undefined, `session_shutdown clears the status (got ${JSON.stringify(cleared)})`);
	await new Promise((r) => setTimeout(r, 30));
	ok(qf.go === before, `no further Go fetch after shutdown (got ${qf.go})`);

	// Missing Go key: silent, no fetch, no error line.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, statuses } = usageCtx("opencode-go", "deepseek-v4.1-flash", { opencodeGoKey: null }));
	qf.go = 0;
	globalThis.fetch = fetchRouter({ counters: qf });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.go === 0, `no Go key fetches nothing (got ${qf.go})`);
	const quiet = statuses[statuses.length - 1];
	ok(!quiet || quiet.text === undefined, `no Go key shows nothing (got ${JSON.stringify(quiet)})`);

	// Malformed usage payload surfaces as an error, not a bare label.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, statuses } = usageCtx("opencode-go", "deepseek-v4.1-flash", { opencodeGoKey: "GO" }));
	globalThis.fetch = fetchRouter({ go: { usage: {} } });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	const errored = statuses[statuses.length - 1];
	ok(errored && /OpenCode Go unexpected response/.test(errored.text), `malformed payload shows an error (got ${JSON.stringify(errored)})`);
});

// ─── 0e. opencode-go edge cases: exhausted/empty meters, 403, path fallback ──
await group("opencode-go usage status edge cases", async () => {
	// A rate-limited (100%) weekly meter and a 0% rolling meter with no
	// resetsAt must render cleanly — red/bold at 100%, no "NaNd" at 0%.
	let inst = fakePi();
	ext(inst.pi);
	let { ctx, statuses } = usageCtx("opencode-go", "deepseek-v4.1-flash", { opencodeGoKey: "GO" });
	const payload = {
		usage: {
			rolling: { status: "ok", percent: 0 },
			weekly: { status: "rate-limited", percent: 100, resetsAt: iso(2 * 24 * 3600 * 1000) },
			monthly: { status: "ok", percent: 83, resetsAt: iso(28 * 24 * 3600 * 1000) },
		},
	};
	globalThis.fetch = fetchRouter({ go: payload });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	let last = statuses[statuses.length - 1];
	ok(last && /0%/.test(last.text) && !/NaN/.test(last.text), `0% without resetsAt renders no NaN (got ${JSON.stringify(last)})`);
	ok(last && /<error>\*100%\*<\/>/.test(last.text), `rate-limited 100% is bold red (got ${JSON.stringify(last)})`);

	// 403 with an entitlement message: shown as a short error, not "HTTP 403",
	// and without doubling the "OpenCode Go" label prefix.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, statuses } = usageCtx("opencode-go", "deepseek-v4.1-flash", { opencodeGoKey: "GO" }));
	globalThis.fetch = fetchRouter({
		goStatus: 403,
		goBody: { type: "error", error: { type: "EntitlementError", message: "OpenCode Go subscription required." } },
	});
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	last = statuses[statuses.length - 1];
	ok(last && /OpenCode Go subscription required/.test(last.text), `403 entitlement message shown (got ${JSON.stringify(last)})`);
	ok(last && !/OpenCode Go OpenCode Go/.test(last.text), `label not doubled (got ${JSON.stringify(last)})`);

	// 404 on the documented path falls back to the older /zen path.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, statuses } = usageCtx("opencode-go", "deepseek-v4.1-flash", { opencodeGoKey: "GO" }));
	const seen = [];
	globalThis.fetch = async (url) => {
		seen.push(String(url));
		if (String(url).endsWith("/inference/go/v1/usage")) return { ok: false, status: 404, headers: new Headers(), text: async () => "" };
		return jsonResponse(goPayload());
	};
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	ok(seen.length === 2 && seen[1].endsWith("/zen/go/v1/usage"), `404 falls back to /zen usage path (got ${JSON.stringify(seen)})`);
	last = statuses[statuses.length - 1];
	ok(last && /30%/.test(last.text), `fallback payload renders (got ${JSON.stringify(last)})`);
});

// ─── 1. zai lifecycle: session_start shows, session_shutdown clears ──────────
await group("zai usage status lifecycle", async () => {
	let inst = fakePi();
	ext(inst.pi);
	let { ctx, statuses } = usageCtx("zai", "glm-5.2", { zaiKey: "KEY" });
	const qf = { usages: 0, me: 0, zai: 0 };
	globalThis.fetch = fetchRouter({ counters: qf });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20)); // the un-awaited refresh resolves
	ok(qf.zai === 1, `session_start fetches quota once (got ${qf.zai})`);
	ok(qf.usages === 0 && qf.me === 0, `kimi endpoints untouched (got ${JSON.stringify(qf)})`);
	const last = statuses[statuses.length - 1];
	ok(last && last.key === "coding-plans" && /zai Pro/.test(last.text) && /42%/.test(last.text), `renders "zai Pro … 42%" (got ${JSON.stringify(last)})`);
	ok(last && !/│/.test(last.text), `owns no pipe separator (got ${JSON.stringify(last)})`);
	ok(last && last.text.startsWith("<dim>[</>") && last.text.endsWith("<dim>]\u00A0</>"), `wrapped in dim brackets + trailing NBSP (got ${JSON.stringify(last)})`);

	const before = qf.zai;
	statuses.length = 0;
	await inst.fire("session_shutdown", {}, ctx);
	const cleared = statuses[statuses.length - 1];
	ok(cleared && cleared.key === "coding-plans" && cleared.text === undefined, `session_shutdown clears the status (got ${JSON.stringify(cleared)})`);
	await new Promise((r) => setTimeout(r, 30));
	ok(qf.zai === before, `no further fetch after shutdown (got ${qf.zai})`);

	// Unhandled provider active: reconcile() stops, so no status line, no fetch.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, statuses } = usageCtx("other-provider", "glm-5.2", { zaiKey: "KEY" }));
	qf.zai = 0;
	globalThis.fetch = fetchRouter({ counters: qf });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.zai === 0, `unhandled provider fetches nothing (got ${qf.zai})`);
	const nop = statuses[statuses.length - 1];
	ok(!nop || nop.text === undefined, `unhandled provider shows no status (got ${JSON.stringify(nop)})`);

	// zai model active but no zai key: silent, no error line, no fetch.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, statuses } = usageCtx("zai", "glm-5.2")); // zaiKey defaults to undefined
	qf.zai = 0;
	globalThis.fetch = fetchRouter({ counters: qf });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.zai === 0, `no zai key fetches nothing (got ${qf.zai})`);
	const quiet = statuses[statuses.length - 1];
	ok(!quiet || quiet.text === undefined, `no zai key shows nothing (got ${JSON.stringify(quiet)})`);
});

// ─── 1b. a 0% window with no nextResetTime must not render "NaNd" ────────────
// Regression: a freshly-reset window (0% used) can come back from the quota
// API without a nextResetTime. The subtraction yields NaN; the `<= 0` guard
// in resetIn doesn't catch it (NaN comparisons are false), so the tag fell
// through to `${NaN}d` and the footer showed `0% NaNd`.
await group("zai usage status tolerates a 0% window with no nextResetTime", async () => {
	const { pi, fire } = fakePi();
	ext(pi);
	const { ctx, statuses } = usageCtx("zai", "glm-5.2", { zaiKey: "KEY" });
	globalThis.fetch = fetchRouter({
		// 5h window at 0%, freshly reset — server omits nextResetTime.
		zaiLimits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 0 }],
	});

	await fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	const last = statuses[statuses.length - 1];
	ok(last && /0%/.test(last.text), `renders 0% (got ${JSON.stringify(last)})`);
	ok(last && !/NaN/i.test(last.text || ""), `no NaN in output (got ${JSON.stringify(last)})`);
});

// ─── 1c. zai plan generation (V1/V2/V3) from subscription/list ───────────────
await group("zai plan generation tag", async () => {
	const renderZai = async (routerOpts) => {
		const { pi, fire } = fakePi();
		ext(pi);
		const { ctx, statuses } = usageCtx("zai", "glm-5.2", { zaiKey: "KEY" });
		globalThis.fetch = fetchRouter(routerOpts);
		await fire("session_start", {}, ctx);
		await new Promise((r) => setTimeout(r, 20));
		return statuses[statuses.length - 1];
	};

	// V3: credit windows + subscription version V3; both endpoints fetched.
	const qf = { usages: 0, me: 0, zai: 0, sub: 0 };
	let last = await renderZai({
		counters: qf,
		zaiLimits: [tokenLimit(42, 3 * 3600 * 1000, "CREDIT_LIMIT")],
		zaiSubs: zaiSubscription("V3"),
	});
	ok(last && /zai Pro V3/.test(last.text), `renders V3 tag (got ${JSON.stringify(last)})`);
	ok(qf.zai === 1 && qf.sub === 1, `fetches quota and subscription list (got ${JSON.stringify(qf)})`);

	// Legacy V2 (token windows).
	last = await renderZai({ zaiSubs: zaiSubscription("V2") });
	ok(last && /zai Pro V2/.test(last.text), `renders V2 tag on token windows (got ${JSON.stringify(last)})`);

	// Legacy V1.
	last = await renderZai({ zaiSubs: zaiSubscription("V1") });
	ok(last && /zai Pro V1/.test(last.text), `renders V1 tag (got ${JSON.stringify(last)})`);

	// Only the VALID subscription's version is used.
	last = await renderZai({
		zaiSubs: { success: true, code: 200, data: [
			{ status: "EXPIRED", version: "V1" },
			{ status: "VALID", version: "V3" },
		] },
	});
	ok(last && /zai Pro V3/.test(last.text) && !/V1/.test(last.text), `picks valid subscription version (got ${JSON.stringify(last)})`);

	// Migration can leave a future VALID plan before the current one in the list.
	last = await renderZai({
		zaiSubs: { success: true, code: 200, data: [
			{ status: "VALID", version: "V3", inCurrentPeriod: false },
			{ status: "VALID", version: "V2", inCurrentPeriod: true },
		] },
	});
	ok(last && /zai Pro V2/.test(last.text) && !/V3/.test(last.text), `prefers the current-period subscription (got ${JSON.stringify(last)})`);

	// Multiple current plans with conflicting generations are ambiguous.
	last = await renderZai({
		zaiSubs: { success: true, code: 200, data: [
			{ status: "VALID", version: "V1", inCurrentPeriod: true },
			{ status: "VALID", version: "V3", inCurrentPeriod: true },
		] },
	});
	ok(last && /42%/.test(last.text) && !/zai Pro V/.test(last.text), `conflicting current subscriptions show no version (got ${JSON.stringify(last)})`);

	// Nor is a future-only or unmarked overlapping list enough to identify the plan.
	last = await renderZai({
		zaiSubs: { success: true, code: 200, data: [
			{ status: "VALID", version: "V3", inCurrentPeriod: false },
		] },
	});
	ok(last && !/zai Pro V/.test(last.text), `future-only subscription shows no version (got ${JSON.stringify(last)})`);
	last = await renderZai({
		zaiSubs: { success: true, code: 200, data: [
			{ status: "VALID", version: "V1" },
			{ status: "VALID", version: "V3" },
		] },
	});
	ok(last && !/zai Pro V/.test(last.text), `overlapping subscriptions without current markers show no version (got ${JSON.stringify(last)})`);

	// Subscription failure: usage still renders; no exact version is inferred.
	last = await renderZai({ subFails: true, zaiLimits: [tokenLimit(42, 3 * 3600 * 1000, "CREDIT_LIMIT")] });
	ok(last && /42%/.test(last.text) && !/zai Pro V/.test(last.text), `credit windows do not guess V3 after subscription failure (got ${JSON.stringify(last)})`);
	ok(last && !/HTTP/.test(last.text), `subscription failure shows no error (got ${JSON.stringify(last)})`);

	// Subscription failure on legacy token windows: no guess between V1/V2.
	last = await renderZai({ subFails: true });
	ok(last && /42%/.test(last.text) && /zai Pro(?! V)/.test(last.text), `legacy without subscription shows no version (got ${JSON.stringify(last)})`);
});

// ─── 1d. subscription lookups are cached; failures are retried ───────────────
await group("zai plan generation lookup cache", async () => {
	const { ctx } = usageCtx("zai", "glm-5.2", { zaiKey: "KEY" });
	const qf = { zai: 0, sub: 0 };
	globalThis.fetch = fetchRouter({ counters: qf, zaiSubs: zaiSubscription("V3") });

	const first = await zaiMod.zaiAdapter.fetch(ctx, undefined);
	ok(first?.version === "V3" && Number.isFinite(first?.versionCheckedAt), `initial lookup returns version and timestamp (got ${JSON.stringify(first)})`);
	const second = await zaiMod.zaiAdapter.fetch(ctx, first);
	ok(
		qf.zai === 2 && qf.sub === 1 && second?.version === "V3" && second?.versionCheckedAt === first?.versionCheckedAt,
		`fresh lookup is reused while quota refreshes (got ${JSON.stringify(qf)})`,
	);

	// Six minutes old is beyond the five-minute TTL.
	const stale = { ...first, versionCheckedAt: (first?.versionCheckedAt ?? 0) - 6 * 60_000 };
	const third = await zaiMod.zaiAdapter.fetch(ctx, stale);
	ok(qf.zai === 3 && qf.sub === 2 && third?.version === "V3", `stale lookup is refreshed (got ${JSON.stringify(qf)})`);

	globalThis.fetch = fetchRouter({ counters: qf, zaiSubs: zaiSubscription("V3"), subFails: true });
	const failed = await zaiMod.zaiAdapter.fetch(ctx, {
		...third,
		versionCheckedAt: (third?.versionCheckedAt ?? 0) - 6 * 60_000,
	});
	ok(
		failed && failed.version === undefined && failed.versionCheckedAt === undefined && qf.sub === 3,
		`failed lookup omits the tag and is not cached (got ${JSON.stringify({ failed, qf })})`,
	);

	globalThis.fetch = fetchRouter({ counters: qf, zaiSubs: zaiSubscription("V2") });
	const retried = await zaiMod.zaiAdapter.fetch(ctx, failed);
	ok(qf.sub === 4 && retried?.version === "V2", `failed lookup is retried on the next refresh (got ${JSON.stringify({ retried, qf })})`);
});

// ─── 2. zai refresh on agent_end (debounced), not immediate ──────────────────
await group("zai usage status refresh on agent_end", async () => {
	const { pi, fire } = fakePi();
	ext(pi);
	const { ctx } = usageCtx("zai", "glm-5.2", { zaiKey: "KEY" });
	const qf = { usages: 0, me: 0, zai: 0 };
	globalThis.fetch = fetchRouter({ counters: qf });

	await fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20)); // initial refresh
	const base = qf.zai;
	ok(base === 1, "sanity: initial refresh ran");

	// agent_end schedules a debounced refresh (not immediate).
	await fire("agent_end", {}, ctx);
	ok(qf.zai === base, `refresh is debounced, not immediate (got ${qf.zai})`);
	await new Promise((r) => setTimeout(r, 40)); // debounce 10ms + fetch
	ok(qf.zai === base + 1, `agent_end triggers a refresh (got ${qf.zai})`);

	// shutdown cancels a pending debounced refresh.
	const before = qf.zai;
	await fire("agent_end", {}, ctx); // schedules a debounce
	await fire("session_shutdown", {}, ctx); // cancels it
	await new Promise((r) => setTimeout(r, 40));
	ok(qf.zai === before, `shutdown cancels pending debounced refresh (got ${qf.zai})`);
});

// ─── 3. zai: stale ctx (runner disposed without session_shutdown) ────────────
// Regression for the uncaughtException crash: refresh()'s gen guard only
// catches in-flight fetches across a stop(). If the ctx goes stale WITHOUT
// stop() running first (runner disposed via a path that skipped
// session_shutdown), a queued tick passed the guard and render(staleCtx)
// threw an unhandled rejection → uncaughtCrash → exit. Now refresh() catches
// it and halts polling; the next session_start rebinds.
await group("zai usage status survives a stale ctx", async () => {
	const { pi, fire } = fakePi();
	ext(pi);
	const { ctx } = usageCtx("zai", "glm-5.2", { zaiKey: "KEY" });
	const qf = { usages: 0, me: 0, zai: 0 };
	globalThis.fetch = fetchRouter({ counters: qf });

	await fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20)); // initial refresh renders
	ok(qf.zai === 1, "initial refresh ran");

	// Simulate the runner being disposed without session_shutdown: the captured
	// ctx's ui/modelRegistry/model getters start throwing "stale" the way pi's
	// assertActive does. (fetch touches ctx.modelRegistry + ctx.model first, so
	// the original throw came from there; render then touches ctx.ui.)
	const staleErr = new Error("stale ctx");
	for (const prop of ["ui", "modelRegistry", "model"]) {
		Object.defineProperty(ctx, prop, { get() { throw staleErr; }, configurable: true });
	}

	// A debounced refresh (agent_end) now runs against the stale ctx. Before the
	// fix this rejected unhandled and killed the test process here — reaching the
	// next line at all proves the rejection was caught.
	await fire("agent_end", {}, ctx);
	await new Promise((r) => setTimeout(r, 40)); // debounce (10ms) + the doomed refresh

	// Polling has halted: a further agent_end schedules nothing (no active
	// provider), so no extra fetch occurs.
	const after = qf.zai;
	await fire("agent_end", {}, ctx);
	await new Promise((r) => setTimeout(r, 40));
	ok(qf.zai === after, `stale ctx halts polling — no further fetch (got ${qf.zai}, want ${after})`);

	// And the next session_start with a fresh ctx rebinds and resumes — the
	// halt is recoverable, not a permanent dead state. The row returns from the
	// still-fresh cache without a refetch (switch-back reuse); the fetch path
	// is proven recovered by the next agent_end refresh.
	const fresh = usageCtx("zai", "glm-5.2", { zaiKey: "KEY" });
	await fire("session_start", {}, fresh.ctx);
	const revived = fresh.statuses[fresh.statuses.length - 1];
	ok(revived && /zai Pro/.test(revived.text), `row restored from cache on rebind (got ${JSON.stringify(revived)})`);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.zai === after, `fresh cache reused — no refetch on rebind (got ${qf.zai}, want ${after})`);
	await fire("agent_end", {}, fresh.ctx);
	await new Promise((r) => setTimeout(r, 40)); // debounce (10ms) + fetch
	ok(qf.zai === after + 1, `fetch path recovered after the halt (got ${qf.zai}, want ${after + 1})`);
});

// ═══ kimi adapter ════════════════════════════════════════════════════════════

// ─── 4. kimi lifecycle: session_start shows, session_shutdown clears ─────────
await group("kimi usage status lifecycle", async () => {
	let inst = fakePi();
	ext(inst.pi);
	let { ctx, statuses } = usageCtx("kimi-coding");
	const qf = { usages: 0, me: 0, zai: 0 };
	globalThis.fetch = fetchRouter({ counters: qf });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20)); // the un-awaited refresh resolves
	ok(qf.usages === 1, `session_start fetches usage once (got ${qf.usages})`);
	ok(qf.me === 1, `session_start fetches /me once (got ${qf.me})`);
	ok(qf.zai === 0, `zai endpoint untouched (got ${qf.zai})`);
	const last = statuses[statuses.length - 1];
	ok(last && last.key === "coding-plans" && /Kimi/.test(last.text), `renders "Kimi …" (got ${JSON.stringify(last)})`);
	ok(last && /Allegretto/.test(last.text), `renders plan name from /me (got ${JSON.stringify(last)})`);
	// No window labels: entries are pct + reset tag, shorter window (5h) first.
	ok(last && /3%/.test(last.text) && /1%/.test(last.text), `renders both window pcts (got ${JSON.stringify(last)})`);
	ok(last && last.text.indexOf("3%") < last.text.indexOf("1%"), `shorter window first (got ${JSON.stringify(last)})`);
	ok(last && !/NaN/i.test(last.text), `no NaN in output (got ${JSON.stringify(last)})`);
	ok(last && !/│/.test(last.text), `owns no pipe separator (got ${JSON.stringify(last)})`);
	ok(last && last.text.startsWith("<dim>[</>") && last.text.endsWith("<dim>]\u00A0</>"), `wrapped in dim brackets + trailing NBSP (got ${JSON.stringify(last)})`);

	const before = qf.usages;
	statuses.length = 0;
	await inst.fire("session_shutdown", {}, ctx);
	const cleared = statuses[statuses.length - 1];
	ok(cleared && cleared.key === "coding-plans" && cleared.text === undefined, `session_shutdown clears the status (got ${JSON.stringify(cleared)})`);
	await new Promise((r) => setTimeout(r, 30));
	ok(qf.usages === before, `no further fetch after shutdown (got ${qf.usages})`);

	// No kimi key: silent, no error line, no fetch. (null, not undefined: a
	// destructuring default would swallow undefined.)
	inst = fakePi();
	ext(inst.pi);
	({ ctx, statuses } = usageCtx("kimi-coding", "k3", { kimiKey: null }));
	qf.usages = 0; qf.me = 0;
	globalThis.fetch = fetchRouter({ counters: qf });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.usages === 0 && qf.me === 0, `no kimi key fetches nothing (got ${JSON.stringify(qf)})`);
	const quiet = statuses[statuses.length - 1];
	ok(!quiet || quiet.text === undefined, `no kimi key shows nothing (got ${JSON.stringify(quiet)})`);
});

// ─── 4b. a 0% window with no resetTime must not render "NaNd" ───────────────
// Regression: a freshly-reset window (0% used) can come back from the usage
// API without a resetTime. Date.parse(undefined) yields NaN; the `<= 0` guard
// in resetIn doesn't catch it (NaN comparisons are false), so the tag fell
// through to `${NaN}d` and the footer showed `0% NaNd`.
await group("kimi usage status tolerates a 0% window with no resetTime", async () => {
	const { pi, fire } = fakePi();
	ext(pi);
	const { ctx, statuses } = usageCtx("kimi-coding");
	globalThis.fetch = fetchRouter({ kimi: kimiPayload({ fiveHUsed: "0", fiveHReset: false }) });

	await fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	const last = statuses[statuses.length - 1];
	ok(last && /0%/.test(last.text), `renders 0% (got ${JSON.stringify(last)})`);
	ok(last && !/NaN/i.test(last.text || ""), `no NaN in output (got ${JSON.stringify(last)})`);
});

// ─── 4c. a failing /me must not break the usage display ─────────────────────
// The plan-name fetch is best-effort: its error is swallowed (retried on the
// next refresh), the usage rows still render, just without the plan name.
await group("kimi usage status tolerates /me failure", async () => {
	const { pi, fire } = fakePi();
	ext(pi);
	const { ctx, statuses } = usageCtx("kimi-coding");
	globalThis.fetch = fetchRouter({ meFails: true });

	await fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	const last = statuses[statuses.length - 1];
	ok(last && /3%/.test(last.text), `usage rows still render (got ${JSON.stringify(last)})`);
	ok(last && !/Allegretto/.test(last.text) && !/HTTP/.test(last.text), `no plan name, no error shown (got ${JSON.stringify(last)})`);
});

// ─── 5. kimi refresh on agent_end (debounced), not immediate ────────────────
await group("kimi usage status refresh on agent_end", async () => {
	const { pi, fire } = fakePi();
	ext(pi);
	const { ctx } = usageCtx("kimi-coding");
	const qf = { usages: 0, me: 0, zai: 0 };
	globalThis.fetch = fetchRouter({ counters: qf });

	await fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20)); // initial refresh
	const base = qf.usages;
	ok(base === 1, "sanity: initial refresh ran");

	// agent_end schedules a debounced refresh (not immediate).
	await fire("agent_end", {}, ctx);
	ok(qf.usages === base, `refresh is debounced, not immediate (got ${qf.usages})`);
	await new Promise((r) => setTimeout(r, 40)); // debounce 10ms + fetch
	ok(qf.usages === base + 1, `agent_end triggers a refresh (got ${qf.usages})`);
	ok(qf.me === 1, `/me is fetched once, not on every refresh (got ${qf.me})`);

	// shutdown cancels a pending debounced refresh.
	const before = qf.usages;
	await fire("agent_end", {}, ctx); // schedules a debounce
	await fire("session_shutdown", {}, ctx); // cancels it
	await new Promise((r) => setTimeout(r, 40));
	ok(qf.usages === before, `shutdown cancels pending debounced refresh (got ${qf.usages})`);
});

// ─── 6. kimi: stale ctx (runner disposed without session_shutdown) ──────────
await group("kimi usage status survives a stale ctx", async () => {
	const { pi, fire } = fakePi();
	ext(pi);
	const { ctx } = usageCtx("kimi-coding");
	const qf = { usages: 0, me: 0, zai: 0 };
	globalThis.fetch = fetchRouter({ counters: qf });

	await fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20)); // initial refresh renders
	ok(qf.usages === 1, "initial refresh ran");

	const staleErr = new Error("stale ctx");
	for (const prop of ["ui", "modelRegistry", "model"]) {
		Object.defineProperty(ctx, prop, { get() { throw staleErr; }, configurable: true });
	}

	await fire("agent_end", {}, ctx);
	await new Promise((r) => setTimeout(r, 40)); // debounce (10ms) + the doomed refresh

	const after = qf.usages;
	await fire("agent_end", {}, ctx);
	await new Promise((r) => setTimeout(r, 40));
	ok(qf.usages === after, `stale ctx halts polling — no further fetch (got ${qf.usages}, want ${after})`);

	const fresh = usageCtx("kimi-coding");
	await fire("session_start", {}, fresh.ctx);
	const revived = fresh.statuses[fresh.statuses.length - 1];
	ok(revived && /Kimi/.test(revived.text), `row restored from cache on rebind (got ${JSON.stringify(revived)})`);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.usages === after, `fresh cache reused — no refetch on rebind (got ${qf.usages}, want ${after})`);
	await fire("agent_end", {}, fresh.ctx);
	await new Promise((r) => setTimeout(r, 40)); // debounce (10ms) + fetch
	ok(qf.usages === after + 1, `fetch path recovered after the halt (got ${qf.usages}, want ${after + 1})`);
});

// ═══ openrouter adapter ═════════════════════════════════════════════════════

// ─── 6b. openrouter lifecycle: session_start shows, session_shutdown clears ──
await group("openrouter credit balance lifecycle", async () => {
	let inst = fakePi();
	ext(inst.pi);
	let { ctx, statuses } = usageCtx("openrouter", "anthropic/claude-fable-5.2", { openrouterKey: "KEY" });
	const qf = { usages: 0, me: 0, zai: 0, credits: 0, key: 0 };
	globalThis.fetch = fetchRouter({ counters: qf });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.credits === 1 && qf.key === 1, `session_start fetches /credits and /key once (got ${JSON.stringify(qf)})`);
	ok(qf.usages === 0 && qf.me === 0 && qf.zai === 0, `other endpoints untouched (got ${JSON.stringify(qf)})`);
	const last = statuses[statuses.length - 1];
	ok(last && last.key === "coding-plans" && /OpenRouter/.test(last.text), `renders "OpenRouter …" (got ${JSON.stringify(last)})`);
	ok(last && last.text.includes("<success>$74.75</>"), `renders account remaining in dollars (got ${JSON.stringify(last)})`);
	ok(last && last.text.startsWith("<dim>[</>") && last.text.endsWith("<dim>]\u00A0</>"), `wrapped in dim brackets + trailing NBSP (got ${JSON.stringify(last)})`);

	const before = qf.credits;
	statuses.length = 0;
	await inst.fire("session_shutdown", {}, ctx);
	const cleared = statuses[statuses.length - 1];
	ok(cleared && cleared.key === "coding-plans" && cleared.text === undefined, `session_shutdown clears the status (got ${JSON.stringify(cleared)})`);
	await new Promise((r) => setTimeout(r, 30));
	ok(qf.credits === before, `no further fetch after shutdown (got ${qf.credits})`);

	// No openrouter key: silent, no error line, no fetch.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, statuses } = usageCtx("openrouter", "anthropic/claude-fable-5.2", { openrouterKey: null }));
	qf.credits = 0;
	qf.key = 0;
	globalThis.fetch = fetchRouter({ counters: qf });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.credits === 0 && qf.key === 0, `no openrouter key fetches nothing (got ${JSON.stringify(qf)})`);
	const quiet = statuses[statuses.length - 1];
	ok(!quiet || quiet.text === undefined, `no openrouter key shows nothing (got ${JSON.stringify(quiet)})`);
});

// ─── 6c. openrouter: key cap and /credits 403 fallback ─────────────────────
await group("openrouter remaining respects key cap and /key fallback", async () => {
	// The key's enforced budget is lower than the account balance: show the
	// amount that actually blocks the next request, in the low-balance warning.
	let inst = fakePi();
	ext(inst.pi);
	let { ctx, statuses } = usageCtx("openrouter", "openai/gpt-5", { openrouterKey: "KEY" });
	globalThis.fetch = fetchRouter({
		keyInfo: { effective_budget: { remaining_usd: 3.25 }, limit_remaining: 9 },
	});
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	let last = statuses[statuses.length - 1];
	ok(last && last.text.includes("<warning>$3.25</>"), `lower key budget wins over account balance (got ${JSON.stringify(last)})`);
	ok(last && !last.text.includes("$74.75"), `account balance hidden when a tighter cap applies (got ${JSON.stringify(last)})`);

	// /credits 403 (key without account-level visibility): fall back to /key's
	// limit_remaining.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, statuses } = usageCtx("openrouter", "openai/gpt-5", { openrouterKey: "KEY" }));
	globalThis.fetch = fetchRouter({ creditsStatus: 403, keyInfo: { limit_remaining: 12.5 } });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	last = statuses[statuses.length - 1];
	ok(last && last.text.includes("<success>$12.50</>"), `falls back to key limit when /credits is forbidden (got ${JSON.stringify(last)})`);

	// /credits 403 and no key budget: surface the error.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, statuses } = usageCtx("openrouter", "openai/gpt-5", { openrouterKey: "KEY" }));
	globalThis.fetch = fetchRouter({ creditsStatus: 403 });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	last = statuses[statuses.length - 1];
	ok(last && /OpenRouter HTTP 403/.test(last.text), `no balance source shows an error row (got ${JSON.stringify(last)})`);
});

// ─── 6d. openrouter: exhausted and negative balances ────────────────────────
await group("openrouter credit balance edge values", async () => {
	let inst = fakePi();
	ext(inst.pi);
	let { ctx, statuses } = usageCtx("openrouter", "openai/gpt-5", { openrouterKey: "KEY" });
	globalThis.fetch = fetchRouter({ credits: { total_credits: 50, total_usage: 50 } });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	let last = statuses[statuses.length - 1];
	ok(last && last.text.includes("<error>$0.00</>"), `zero balance is red (got ${JSON.stringify(last)})`);

	inst = fakePi();
	ext(inst.pi);
	({ ctx, statuses } = usageCtx("openrouter", "openai/gpt-5", { openrouterKey: "KEY" }));
	globalThis.fetch = fetchRouter({ credits: { total_credits: 50, total_usage: 51.2 } });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	last = statuses[statuses.length - 1];
	ok(last && last.text.includes("<error>-$1.20</>"), `negative balance is formatted as -$ (got ${JSON.stringify(last)})`);
});

// ═══ vercel token pass adapter ══════════════════════════════════════════════

// ─── 6e. vercel lifecycle: shows on a featured model, silent without a pass/key ─
await group("vercel token pass usage status lifecycle", async () => {
	let inst = fakePi();
	ext(inst.pi);
	let { ctx, statuses } = usageCtx("vercel-ai-gateway", "deepseek/deepseek-v4.1-flash-1214", { vercelKey: "KEY" });
	const qf = { usages: 0, me: 0, zai: 0, vercel: 0 };
	globalThis.fetch = fetchRouter({ counters: qf });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.vercel === 1, `session_start fetches credits once (got ${qf.vercel})`);
	ok(qf.usages === 0 && qf.me === 0 && qf.zai === 0, `other endpoints untouched (got ${JSON.stringify(qf)})`);
	const last = statuses[statuses.length - 1];
	ok(last && last.key === "coding-plans" && /Token Pass/.test(last.text), `renders "Token Pass …" (got ${JSON.stringify(last)})`);
	ok(last && /20%/.test(last.text) && /3%/.test(last.text), `renders both window pcts (got ${JSON.stringify(last)})`);
	ok(last && last.text.indexOf("20%") < last.text.indexOf("3%"), `shorter window first (got ${JSON.stringify(last)})`);
	ok(last && !/NaN/i.test(last.text) && !/zai|Kimi/.test(last.text), `no NaN, no other plan (got ${JSON.stringify(last)})`);
	ok(last && last.text.startsWith("<dim>[</>") && last.text.endsWith("<dim>]\u00A0</>"), `wrapped in dim brackets + trailing NBSP (got ${JSON.stringify(last)})`);

	const before = qf.vercel;
	statuses.length = 0;
	await inst.fire("session_shutdown", {}, ctx);
	const cleared = statuses[statuses.length - 1];
	ok(cleared && cleared.key === "coding-plans" && cleared.text === undefined, `session_shutdown clears the status (got ${JSON.stringify(cleared)})`);
	await new Promise((r) => setTimeout(r, 30));
	ok(qf.vercel === before, `no further fetch after shutdown (got ${qf.vercel})`);

	// No gateway key: silent, no error line, no fetch.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, statuses } = usageCtx("vercel-ai-gateway", "deepseek/deepseek-v4.1-flash", { vercelKey: null }));
	qf.vercel = 0;
	globalThis.fetch = fetchRouter({ counters: qf });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.vercel === 0, `no vercel key fetches nothing (got ${qf.vercel})`);
	const quiet = statuses[statuses.length - 1];
	ok(!quiet || quiet.text === undefined, `no vercel key shows nothing (got ${JSON.stringify(quiet)})`);

	// Gateway key present but no active Token Pass: silent, not an error.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, statuses } = usageCtx("vercel-ai-gateway", "deepseek/deepseek-v4.1-flash", { vercelKey: "KEY" }));
	globalThis.fetch = fetchRouter({ vercel: { token_pass: null } });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	const noPass = statuses[statuses.length - 1];
	ok(!noPass || noPass.text === undefined, `token_pass null shows nothing (got ${JSON.stringify(noPass)})`);
});

// ─── 6f. vercel activates only on featured Token Pass models ─────────────────
// Token Pass credit covers only featured models; the gateway's other models
// bill AI Gateway credits, so the row must not show there (and a same-provider
// model switch must clear/restore it).
await group("vercel token pass activates only on featured models", async () => {
	const { pi, fire } = fakePi();
	ext(pi);
	const qf = { usages: 0, me: 0, zai: 0, vercel: 0 };
	globalThis.fetch = fetchRouter({ counters: qf });

	// Non-featured gateway model (e.g. a Claude model): no fetch, no row.
	const other = usageCtx("vercel-ai-gateway", "anthropic/claude-sonnet-5", { vercelKey: "KEY" });
	await fire("session_start", {}, other.ctx);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.vercel === 0, `non-featured model fetches nothing (got ${qf.vercel})`);
	const quiet = other.statuses[other.statuses.length - 1];
	ok(!quiet || quiet.text === undefined, `non-featured model shows nothing (got ${JSON.stringify(quiet)})`);

	// Featured model on the same provider: row appears (a snapshotted alias too).
	const feat = usageCtx("vercel-ai-gateway", "zai/glm-5.3", { vercelKey: "KEY" });
	await fire("model_select", {}, feat.ctx);
	await new Promise((r) => setTimeout(r, 20));
	const shown = feat.statuses[feat.statuses.length - 1];
	ok(shown && /Token Pass/.test(shown.text) && /20%/.test(shown.text), `featured model shows the row (got ${JSON.stringify(shown)})`);
	ok(qf.vercel === 1, `featured model fetches credits (got ${qf.vercel})`);

	// Same provider, non-featured model, same ctx object (as pi reuses it):
	// the row is cleared immediately.
	const before = qf.vercel;
	feat.ctx.model = { ...feat.ctx.model, id: "anthropic/claude-sonnet-5" };
	await fire("model_select", {}, feat.ctx);
	const cleared = feat.statuses[feat.statuses.length - 1];
	ok(cleared && cleared.text === undefined, `row cleared on non-featured model (got ${JSON.stringify(cleared)})`);

	// Back to a featured model on the same ctx within the poll window: cached
	// row returns, no refetch.
	feat.ctx.model = { ...feat.ctx.model, id: "moonshotai/kimi-k3" };
	await fire("model_select", {}, feat.ctx);
	const restored = feat.statuses[feat.statuses.length - 1];
	ok(restored && /Token Pass/.test(restored.text), `row restored from cache (got ${JSON.stringify(restored)})`);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.vercel === before, `fresh cache reused — no refetch (got ${qf.vercel}, want ${before})`);
});

// ─── 6g. vercel Token Pass Plus (no 5h window) and API errors ────────────────
await group("vercel token pass Plus, monthly math, and errors", async () => {
	// Plus ($20): window is null; 25% monthly used (granted 20, remaining 15).
	let inst = fakePi();
	ext(inst.pi);
	let { ctx, statuses } = usageCtx("vercel-ai-gateway", "zai/glm-5.4", { vercelKey: "KEY" });
	globalThis.fetch = fetchRouter({
		vercel: { token_pass: { granted: "20", remaining: "15", resets_at: iso(20 * 24 * 3600 * 1000), window: null } },
	});
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	let last = statuses[statuses.length - 1];
	ok(last && /Token Pass/.test(last.text) && /25%/.test(last.text), `Plus renders monthly pct only (got ${JSON.stringify(last)})`);
	ok(last && (last.text.match(/%/g) ?? []).length === 1, `no 5h window segment on Plus (got ${JSON.stringify(last)})`);
	ok(last && !/NaN/i.test(last.text), `no NaN in output (got ${JSON.stringify(last)})`);

	// An inactive 5h window (null reset time) must render 0% without NaN.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, statuses } = usageCtx("vercel-ai-gateway", "zai/glm-5.4", { vercelKey: "KEY" }));
	globalThis.fetch = fetchRouter({
		vercel: creditsPayload({ remaining: "5", window: { limit: "1", used: "0", started_at: null, resets_at: null } }),
	});
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	last = statuses[statuses.length - 1];
	ok(last && /0%/.test(last.text), `inactive window renders 0% (got ${JSON.stringify(last)})`);
	ok(last && !/NaN/i.test(last.text), `no NaN for a null window reset (got ${JSON.stringify(last)})`);

	// HTTP error renders the label + error, like the other adapters.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, statuses } = usageCtx("vercel-ai-gateway", "zai/glm-5.4", { vercelKey: "KEY" }));
	globalThis.fetch = async () => ({ ok: false, status: 401, headers: new Headers(), text: async () => "" });
	await inst.fire("session_start", {}, ctx);
	await new Promise((r) => setTimeout(r, 20));
	last = statuses[statuses.length - 1];
	ok(last && /Token Pass HTTP 401/.test(last.text), `HTTP error rendered (got ${JSON.stringify(last)})`);
});

// ═══ cross-plan ══════════════════════════════════════════════════════════════

// ─── 7. switching providers swaps the footer row ─────────────────────────────
await group("provider switch swaps the plan row", async () => {
	const { pi, fire } = fakePi();
	ext(pi);
	const qf = { usages: 0, me: 0, zai: 0 };
	globalThis.fetch = fetchRouter({ counters: qf });

	const z = usageCtx("zai", "glm-5.2", { zaiKey: "KEY" });
	await fire("session_start", {}, z.ctx);
	await new Promise((r) => setTimeout(r, 20));
	let last = z.statuses[z.statuses.length - 1];
	ok(last && /zai Pro/.test(last.text) && !/Kimi/.test(last.text), `zai row while zai active (got ${JSON.stringify(last)})`);
	ok(qf.zai === 1 && qf.usages === 0, `only zai fetched (got ${JSON.stringify(qf)})`);

	const k = usageCtx("kimi-coding", "k3-256k");
	await fire("model_select", {}, k.ctx);
	await new Promise((r) => setTimeout(r, 20));
	last = k.statuses[k.statuses.length - 1];
	ok(last && /Kimi/.test(last.text), `kimi row after switch (got ${JSON.stringify(last)})`);
	ok(last && !/zai Pro/.test(last.text), `no stale zai row (got ${JSON.stringify(last)})`);
	ok(qf.usages === 1, `kimi fetched on switch (got ${JSON.stringify(qf)})`);
});

// ─── 7b. switch behavior: immediate swap, fresh reuse, stale refetch ──────
await group("provider switch is immediate and cache-aware", async () => {
	const { pi, fire } = fakePi();
	ext(pi);
	const qf = { usages: 0, me: 0, zai: 0 };
	globalThis.fetch = fetchRouter({ counters: qf });

	// zai active, row rendered.
	const z = usageCtx("zai", "glm-5.2", { zaiKey: "KEY" });
	await fire("session_start", {}, z.ctx);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.zai === 1, "sanity: zai fetched once");

	// Switch to kimi: the zai row is replaced synchronously — before kimi's
	// fetch lands — by a dim "Kimi …" placeholder (first fetch in flight).
	const k = usageCtx("kimi-coding", "k3");
	await fire("model_select", {}, k.ctx);
	const immediate = k.statuses[k.statuses.length - 1];
	ok(immediate && /Kimi/.test(immediate.text) && /…/.test(immediate.text), `immediate placeholder while fetching (got ${JSON.stringify(immediate)})`);
	ok(!/zai Pro/.test(immediate.text), `old provider's row gone immediately (got ${JSON.stringify(immediate)})`);
	await new Promise((r) => setTimeout(r, 20));
	const landed = k.statuses[k.statuses.length - 1];
	ok(landed && /Allegretto/.test(landed.text) && !/…/.test(landed.text), `placeholder replaced by the real row (got ${JSON.stringify(landed)})`);

	// Switch back to zai within the poll window: the cached row returns
	// instantly, with no refetch — cycling providers must not over-fetch.
	const before = qf.zai;
	const z2 = usageCtx("zai", "glm-5.2", { zaiKey: "KEY" });
	await fire("model_select", {}, z2.ctx);
	const back = z2.statuses[z2.statuses.length - 1];
	ok(back && /zai Pro/.test(back.text) && /42%/.test(back.text), `zai row restored from cache instantly (got ${JSON.stringify(back)})`);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.zai === before, `no refetch while the cache is fresh (got ${qf.zai}, want ${before})`);

	// Once the cache is older than the poll window, switch-back refetches.
	// The staleness decision is synchronous in reconcile, so Date.now is only
	// patched across the fire — never across an await (fetchedAt must stamp
	// with the real clock).
	const realNow = Date.now;
	Date.now = () => realNow() + 61_000;
	const z3 = usageCtx("zai", "glm-5.2", { zaiKey: "KEY" });
	const fired = fire("model_select", {}, z3.ctx);
	Date.now = realNow;
	await fired;
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.zai === before + 1, `stale cache refetches on switch-back (got ${qf.zai}, want ${before + 1})`);

	// Cycling through a non-plan provider also keeps the cache: the row is
	// removed immediately (stop) but the data survives for the return trip.
	const op = usageCtx("other-provider", "glm-5.2", { zaiKey: "KEY" });
	await fire("model_select", {}, op.ctx);
	const cleared = op.statuses[op.statuses.length - 1];
	ok(cleared && cleared.text === undefined, `row removed immediately on a non-plan provider (got ${JSON.stringify(cleared)})`);
	const b2 = qf.zai;
	const z4 = usageCtx("zai", "glm-5.2", { zaiKey: "KEY" });
	await fire("model_select", {}, z4.ctx);
	const back4 = z4.statuses[z4.statuses.length - 1];
	ok(back4 && /zai Pro/.test(back4.text), `row restored after a non-plan detour (got ${JSON.stringify(back4)})`);
	await new Promise((r) => setTimeout(r, 20));
	ok(qf.zai === b2, `no refetch after a non-plan detour within the poll window (got ${qf.zai}, want ${b2})`);
});

// ─── 7c. a keyless plan never flashes the placeholder on reactivation ─────
// fetch() resolving undefined ("nothing to show": no API key) is remembered,
// so reactivating such a plan renders blank immediately — the "…"
// placeholder is for plans that will actually show data. (The very first
// activation may flash briefly until the key check resolves; there is no
// sync way to know a key is absent.)
await group("keyless plan never flashes the placeholder on reactivation", async () => {
	const { pi, fire } = fakePi();
	ext(pi);
	const { ctx: kctx, statuses } = usageCtx("kimi-coding", "k3", { kimiKey: null });
	await fire("session_start", {}, kctx);
	await new Promise((r) => setTimeout(r, 20));
	const quiet = statuses[statuses.length - 1];
	ok(!quiet || quiet.text === undefined, `keyless plan renders nothing (got ${JSON.stringify(quiet)})`);

	// Detour via a keyed plan, then back: the immediate render must be blank,
	// not "Kimi …".
	const z = usageCtx("zai", "glm-5.2", { zaiKey: "KEY" });
	await fire("model_select", {}, z.ctx);
	await new Promise((r) => setTimeout(r, 20)); // zai row lands
	const back = usageCtx("kimi-coding", "k3", { kimiKey: null });
	await fire("model_select", {}, back.ctx);
	const imm = back.statuses[back.statuses.length - 1];
	ok(imm && imm.text === undefined, `no placeholder flash on reactivation (got ${JSON.stringify(imm)})`);
	await new Promise((r) => setTimeout(r, 20));
	const still = back.statuses[back.statuses.length - 1];
	ok(!still || still.text === undefined, `stays silent after the key check resolves (got ${JSON.stringify(still)})`);
});

// ═══ kimi auto model switching ═══════════════════════════════════════════════

// ─── 8. context escalation: k3-256k → k3 instead of compaction ──────────────
await group("context escalation", async () => {
	rmSync(stateFile, { force: true }); // clean state → auto defaults on
	const compactEvent = (reason, willRetry = false) => ({
		preparation: {}, branchEntries: [], customInstructions: undefined,
		reason, willRetry, signal: new AbortController().signal,
	});

	// 8a. threshold compaction with k3-256k active → switch + cancel.
	let inst = fakePi();
	ext(inst.pi);
	let { ctx, notifications } = usageCtx("kimi-coding", "k3-256k");
	let results = await inst.fireRet("session_before_compact", compactEvent("threshold"), ctx);
	ok(inst.pi.setModelCalls.length === 1 && inst.pi.setModelCalls[0].id === "k3", `switches to k3 (got ${JSON.stringify(inst.pi.setModelCalls)})`);
	ok(results.some((r) => r?.cancel === true), `cancels compaction (got ${JSON.stringify(results)})`);
	ok(notifications.some((n) => /switched k3-256k → k3/.test(n.message)), `notifies (got ${JSON.stringify(notifications)})`);
	// "warning", not "info": pi's TUI coalesces consecutive status lines, so an
	// info notice would be replaced in place by the "Auto-compaction cancelled"
	// status that follows the cancel. (Regression: the notice was invisible.)
	ok(notifications.some((n) => /switched k3-256k → k3/.test(n.message) && n.level === "warning"), `notice is warning-level so it isn't coalesced away (got ${JSON.stringify(notifications)})`);

	// 8b. manual /compact is never intercepted.
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("kimi-coding", "k3-256k"));
	results = await inst.fireRet("session_before_compact", compactEvent("manual"), ctx);
	ok(inst.pi.setModelCalls.length === 0, "manual /compact: no model switch");
	ok(!results.some((r) => r?.cancel), "manual /compact: not cancelled");

	// 8c. already on k3 → nowhere to escalate, compaction proceeds.
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("kimi-coding", "k3"));
	results = await inst.fireRet("session_before_compact", compactEvent("threshold"), ctx);
	ok(inst.pi.setModelCalls.length === 0 && !results.some((r) => r?.cancel), "k3 active: no interception");

	// 8d. non-kimi provider → no-op.
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("zai", "glm-5.2"));
	results = await inst.fireRet("session_before_compact", compactEvent("threshold"), ctx);
	ok(inst.pi.setModelCalls.length === 0 && !results.some((r) => r?.cancel), "non-kimi: no interception");

	// 8e. setModel fails (no key) → compaction proceeds.
	inst = fakePi();
	inst.pi.setModelResult = false;
	ext(inst.pi);
	({ ctx } = usageCtx("kimi-coding", "k3-256k"));
	results = await inst.fireRet("session_before_compact", compactEvent("threshold"), ctx);
	ok(inst.pi.setModelCalls.length === 1 && !results.some((r) => r?.cancel), "setModel failure: compaction proceeds");

	// 8f. /kimi-auto toggles the feature (off → no interception, on → interception).
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("kimi-coding", "k3-256k"));
	await registerAutoCmd(inst); // registers /kimi-auto (lazy, on key present)
	await inst.commands.get("kimi-auto").handler("off", ctx);
	results = await inst.fireRet("session_before_compact", compactEvent("threshold"), ctx);
	ok(inst.pi.setModelCalls.length === 0 && !results.some((r) => r?.cancel), "toggled off: no interception");
	await inst.commands.get("kimi-auto").handler("on", ctx);
	results = await inst.fireRet("session_before_compact", compactEvent("threshold"), ctx);
	ok(inst.pi.setModelCalls.length === 1 && results.some((r) => r?.cancel), "toggled on: interception resumes");
	ok(JSON.parse(readFileSync(stateFile, "utf8")).auto === true, "toggle persisted to state file");

	// 8g. unrecognized /kimi-auto args show state, with no side effects.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, notifications } = usageCtx("kimi-coding", "k3-256k"));
	await registerAutoCmd(inst);
	await inst.commands.get("kimi-auto").handler("bogus", ctx);
	ok(inst.pi.setModelCalls.length === 0, "unrecognized arg: no model switch");
	ok(notifications.some((n) => /auto switching is on/.test(n.message)), `shows state (got ${JSON.stringify(notifications)})`);
});

// ─── 8h. /kimi-auto registers only once a kimi key is resolvable ───────────
// A user with no kimi provider configured (e.g. z.ai-only) never sees a dead
// /kimi-auto in /help: registration is gated on the kimi API key, which isn't
// available in the factory, only at session_start. Registration is key-based,
// not model-based — a z.ai model active with a kimi key still registers.
await group("/kimi-auto registration gated on kimi key", async () => {
	// No kimi key → command never registered. (null, not undefined: a
	// destructuring default would swallow undefined.)
	let inst = fakePi();
	ext(inst.pi);
	let { ctx } = usageCtx("zai", "glm-5.2", { kimiKey: null });
	await inst.fire("session_start", { reason: "reload" }, ctx);
	ok(!inst.commands.has("kimi-auto"), "no kimi key: /kimi-auto not registered");

	// Key present → registered (even with a non-kimi model active).
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("zai", "glm-5.2"));
	await inst.fire("session_start", { reason: "reload" }, ctx);
	ok(inst.commands.has("kimi-auto"), "kimi key present: /kimi-auto registered");
});

// ─── 9. auto-downgrade on fresh sessions (k3 → k3-256k) ─────────────────────
// pi's setModel persists k3 as the global defaultModel after an escalation,
// so every new session would start on 1M. The extension switches back to
// k3-256k at session_start — but ONLY for genuinely fresh sessions: resumed
// sessions and mid-session manual picks are user intent and left alone.
await group("auto-downgrade on fresh sessions", async () => {
	rmSync(stateFile, { force: true }); // clean state → auto defaults on
	globalThis.fetch = fetchRouter();
	const tick = () => new Promise((r) => setTimeout(r, 5)); // let the voided maybeDowngrade settle

	// 9a. fresh startup on k3 → downgrade + notice.
	let inst = fakePi();
	ext(inst.pi);
	let { ctx, notifications } = usageCtx("kimi-coding", "k3", { entries: 0 });
	await inst.fire("session_start", { reason: "startup" }, ctx);
	await tick();
	ok(inst.pi.setModelCalls.length === 1 && inst.pi.setModelCalls[0].id === "k3-256k", `fresh startup on k3 downgrades (got ${JSON.stringify(inst.pi.setModelCalls)})`);
	ok(notifications.some((n) => /switched k3 → k3-256k/.test(n.message)), `downgrade notice (got ${JSON.stringify(notifications)})`);

	// 9b. /new on k3 → downgrade too.
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("kimi-coding", "k3", { entries: 0 }));
	await inst.fire("session_start", { reason: "new" }, ctx);
	await tick();
	ok(inst.pi.setModelCalls.length === 1, "fresh /new on k3 downgrades");

	// 9c. continued session (pi -c: reason startup, but has messages) → leave alone.
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("kimi-coding", "k3", { entries: 5 }));
	await inst.fire("session_start", { reason: "startup" }, ctx);
	await tick();
	ok(inst.pi.setModelCalls.length === 0, "continued session (messages > 0) is left alone");

	// 9c2. meta entries + a compaction marker = a session with history → leave alone.
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("kimi-coding", "k3", { entries: 0, extraEntries: [{ type: "compaction" }] }));
	await inst.fire("session_start", { reason: "startup" }, ctx);
	await tick();
	ok(inst.pi.setModelCalls.length === 0, "compaction entry present: has history, left alone");

	// 9d. resume/reload reasons → never downgrade, even with no entries.
	for (const reason of ["resume", "fork", "reload"]) {
		inst = fakePi();
		ext(inst.pi);
		({ ctx } = usageCtx("kimi-coding", "k3", { entries: 0 }));
		await inst.fire("session_start", { reason }, ctx);
		await tick();
		ok(inst.pi.setModelCalls.length === 0, `reason ${reason}: no downgrade`);
	}

	// 9e. already on k3-256k / other provider → no-op.
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("kimi-coding", "k3-256k", { entries: 0 }));
	await inst.fire("session_start", { reason: "startup" }, ctx);
	await tick();
	ok(inst.pi.setModelCalls.length === 0, "already on k3-256k: no-op");
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("zai", "glm-5.2", { entries: 0 }));
	await inst.fire("session_start", { reason: "startup" }, ctx);
	await tick();
	ok(inst.pi.setModelCalls.length === 0, "non-kimi provider: no-op");

	// 9f. toggle: /kimi-auto off disables (and persists), on re-enables.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, notifications } = usageCtx("kimi-coding", "k3", { entries: 0 }));
	await registerAutoCmd(inst); // registers /kimi-auto without a downgrade
	await inst.commands.get("kimi-auto").handler("off", ctx);
	await inst.fire("session_start", { reason: "startup" }, ctx);
	await tick();
	ok(inst.pi.setModelCalls.length === 0, "auto off: no downgrade");
	ok(JSON.parse(readFileSync(stateFile, "utf8")).auto === false, "auto persisted as false");
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("kimi-coding", "k3", { entries: 0 }));
	await registerAutoCmd(inst);
	await inst.commands.get("kimi-auto").handler("on", ctx);
	await inst.fire("session_start", { reason: "startup" }, ctx);
	await tick();
	ok(inst.pi.setModelCalls.length === 1, "auto on: downgrade resumes");
	ok(JSON.parse(readFileSync(stateFile, "utf8")).auto === true, "auto persisted as true");

	// 9g. explicit --model on the CLI is user intent → respected.
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("kimi-coding", "k3", { entries: 0 }));
	process.argv.push("--model", "k3");
	try {
		await inst.fire("session_start", { reason: "startup" }, ctx);
		await tick();
		ok(inst.pi.setModelCalls.length === 0, "--model flag: no downgrade");
	} finally {
		process.argv.splice(process.argv.length - 2, 2);
	}

	// 9h. scoped models: downgrade only when k3-256k is in scope.
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("kimi-coding", "k3", {
		entries: 0,
		scopedModels: [{ model: { provider: "kimi-coding", id: "k3" } }],
	}));
	await inst.fire("session_start", { reason: "startup" }, ctx);
	await tick();
	ok(inst.pi.setModelCalls.length === 0, "scoped to k3 only: respected, no downgrade");
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("kimi-coding", "k3", {
		entries: 0,
		scopedModels: [{ model: { provider: "kimi-coding", id: "k3" } }, { model: { provider: "kimi-coding", id: "k3-256k" } }],
	}));
	await inst.fire("session_start", { reason: "startup" }, ctx);
	await tick();
	ok(inst.pi.setModelCalls.length === 1, "k3-256k in scope: downgrades");

	// 9i. bare /kimi-auto toggles the single auto preference.
	inst = fakePi();
	ext(inst.pi);
	({ ctx, notifications } = usageCtx("kimi-coding", "k3-256k"));
	await registerAutoCmd(inst);
	await inst.commands.get("kimi-auto").handler("", ctx); // on → off
	ok(notifications.some((n) => /auto model switching off/.test(n.message)), `bare toggles off (got ${JSON.stringify(notifications)})`);
	await inst.commands.get("kimi-auto").handler("", ctx); // off → on
	ok(notifications.some((n) => /auto model switching on/.test(n.message)), "bare toggles back on");
});

// ─── 10. status-line "auto" tag + state migration ───────────────────────────
await group("status tag + state migration", async () => {
	// 10a. The status line shows a dim "auto" tag while the mode is on; the tag
	// disappears immediately when toggled off (render() runs in the handler).
	rmSync(stateFile, { force: true });
	let inst = fakePi();
	ext(inst.pi);
	let { ctx, statuses } = usageCtx("kimi-coding", "k3-256k");
	globalThis.fetch = fetchRouter();
	await inst.fire("session_start", { reason: "startup" }, ctx);
	await new Promise((r) => setTimeout(r, 20));
	let last = statuses[statuses.length - 1];
	ok(last && /<dim>auto<\/>/.test(last.text), `status shows "auto" tag while on (got ${JSON.stringify(last)})`);
	await inst.commands.get("kimi-auto").handler("off", ctx);
	last = statuses[statuses.length - 1];
	ok(last && /<dim>Kimi/.test(last.text) && !/<dim>auto<\/>/.test(last.text), `tag disappears when toggled off (got ${JSON.stringify(last)})`);

	// 10b. Migration: an old split-toggle state file maps onto the merged
	// toggle — autoEscalate:false alone means auto is off.
	const compactEvent = {
		preparation: {}, branchEntries: [], customInstructions: undefined,
		reason: "threshold", willRetry: false, signal: new AbortController().signal,
	};
	writeFileSync(stateFile, JSON.stringify({ autoEscalate: false }) + "\n");
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("kimi-coding", "k3-256k"));
	let results = await inst.fireRet("session_before_compact", compactEvent, ctx);
	ok(inst.pi.setModelCalls.length === 0 && !results.some((r) => r?.cancel), "migrated autoEscalate:false → auto off (no interception)");
	writeFileSync(stateFile, JSON.stringify({ autoEscalate: true, autoDowngrade: true }) + "\n");
	inst = fakePi();
	ext(inst.pi);
	({ ctx } = usageCtx("kimi-coding", "k3-256k"));
	results = await inst.fireRet("session_before_compact", compactEvent, ctx);
	ok(inst.pi.setModelCalls.length === 1 && results.some((r) => r?.cancel), "migrated both-on → auto on (interception works)");
});

// ─── result ──────────────────────────────────────────────────────────────────
console.log(`\n${passed} passed, ${failed} failed`);
rmSync(stateFile, { force: true });
process.exit(failed === 0 ? 0 : 1);
