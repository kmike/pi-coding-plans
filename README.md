# pi-coding-plans

Coding-plan usage in [pi](https://github.com/earendil-works/pi)'s footer — one extension for the subscription plans you actually code against.

```
12.3 tok/s  zai Pro 42% 3h · 11% 6d
12.3 tok/s  Kimi Allegretto auto 3% 45m · 1% 6d
```

Each quota window shows its used percentage (traffic-light colored by *pace*, not just level — see below) and the time until it resets. Only the plan matching the active model's provider is shown; plans you don't have configured are fully inert — nothing to enable, disable, or configure.

## Supported plans

| Plan | Provider | Shown while active |
|---|---|---|
| [z.ai GLM Coding Plan](https://z.ai/subscribe) | `zai` | 5h + weekly prompt quota, plan tier, peak-window tag |
| [Kimi Code](https://www.kimi.com/code) | `kimi-coding` | 5h rate-limit + weekly quota, plan name, peak-window tag |

Adding a plan is a ~60-line adapter in `src/adapters/` (see `src/types.ts`); the runtime (polling, lifecycle, formatting) is shared.

## Colors

Percentages are green/yellow/red, but the middle band is **projection-based**: at the average burn rate since the window reset, what % would you reach by reset? A 5h window at 40% after 10 minutes is red (unsustainable); a weekly window at 40% on day 1 is yellow (a burst you can ease off from). The bottom 10% is always green (cold starts can't scream red from projection noise) and the top 10% is always red. At ≥100% the number goes bold.

`peak` tags: z.ai's Mon–Fri 14:00–18:00 SGT window burns quota faster on some plan generations (warning-colored); Kimi's 14:00–17:00 Beijing window is a transient 429-overload hint only, no quota effect (dim).

## Kimi auto model switching (k3-256k ↔ k3)

Kimi's k3 and k3-256k are the same model with different context windows (1M vs 256K), and Moonshot preserves the KV cache across the switch. With auto mode **on** (default):

- **Escalation:** when the 256K window fills up, auto-compaction is replaced by a switch to k3 (1M) — no summarization loss, no cache drop. Manual `/compact` is never intercepted. Note k3 burns quota at ~2× the k3-256k rate.
- **Fresh-session downgrade:** pi persists the last model as the global default, so an escalation would leak 1M into every later session. New sessions start back on k3-256k. Resumed/continued sessions and explicit `--model` choices are respected.

Toggle with `/kimi-auto [on|off]` (bare `/kimi-auto` flips it). The dim `auto` tag in the footer shows the state; the preference persists in `~/.pi/agent/kimi-state.json`. The command only exists once a Kimi API key is configured — z.ai-only users never see a dead entry in `/help`.

## Install

```bash
pi install npm:pi-coding-plans                    # from npm
pi install git:github.com/kmike/pi-coding-plans   # from git
pi -e npm:pi-coding-plans                         # try once without installing
```

## Footer layout notes

pi joins extension statuses on one line, sorted alphabetically by status key, separated by a single space. This extension's key is `coding-plans`, which sorts between [pi-tps-footer](https://github.com/kmike/pi-tps-footer) (`0-tps`) and zai-web (`zai-web-mcp`). It deliberately renders **no separator characters of its own** — neighbors like tps already emit their own `│`, and any fixed edge separator can double up with a neighbor's.

Pairs well with:

- **[pi-tps-footer](https://github.com/kmike/pi-tps-footer)** — live tokens-per-second while streaming
- **zai-web** — z.ai web search/fetch tools + the monthly MCP-call budget (a separate quota from the token windows shown here)

## Development

```bash
npm test   # typechecks with tsc, then drives the lifecycle against mocked
           # API responses — loaded via jiti, the same loader pi uses
```

State is never written next to the extension (package dirs are pi-managed and reset on update); the kimi toggle lives in `~/.pi/agent/kimi-state.json`, overridable via `PI_CODING_AGENT_DIR`.

## License

MIT
