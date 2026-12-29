# pi-coding-plans

Coding-plan usage and prepaid credit balances in [pi](https://github.com/earendil-works/pi)'s footer — keep an eye on your quota or balance while you work.

```
[zai Pro 42% 3h · 11% 6d]
[Kimi Allegretto · auto · 3% 45m · 1% 6d]
[OpenRouter · $75.25]
```

Each quota window shows how much of the quota is used and when it resets. Colors track your pace, not just the level: green is comfortable, yellow means you're trending toward the cap, red means you'll hit the cap before the reset at your current rate. The OpenRouter row shows your remaining prepaid balance in US dollars: green is comfortable, yellow is below $5, red is exhausted.

## Zero configuration

There is nothing to set up or enable. As soon as a supported provider is configured and a model from its plan is active, the footer row appears; switch to another model and it disappears. Plans you don't use are never shown.

## Supported providers

| pi provider | API key | What you see |
|---|---|---|
| `zai` — ZAI Coding Plan (global) | `ZAI_API_KEY` | 5-hour and weekly prompt quota, plan tier, `peak` tag during weekday peak hours |
| `kimi-coding` — Kimi For Coding | `KIMI_API_KEY` | 5-hour and weekly quota, plan name |
| `openrouter` — OpenRouter | `OPENROUTER_API_KEY` or `/login openrouter` | Remaining prepaid credit balance in USD, capped by any per-key limit |

(The z.ai China endpoint, `zai-coding-cn`, is not supported yet.)

## Kimi auto model switching

Kimi's k3 and k3-256k are the same model with different context windows (1M vs 256K), and the KV cache survives the switch. With auto mode on (the default):

- when the 256K context fills up, pi escalates to 1M instead of compacting — no summarization loss;
- new sessions start back on 256K, since 1M burns quota about 2× faster.

Toggle with `/kimi-auto [on|off]`; the dim `auto` tag in the footer shows the current state.

## z.ai credit reserve

On V3 plans, model usage and MCP tools (web search, web fetch, zread) share the
same credit pool — an MCP call costs 1.2 credits at the current multipliers.
`/zai-reserve` keeps a floor in the **weekly** credits for the tools (the
5-hour window resets too often to reserve against):

- **soft stop** — a new prompt on the z.ai model is refused once the weekly
  window has that many credits left or fewer; the current run finishes;
- **hard stop** — same, and an in-flight request is aborted before it reaches
  the provider if the weekly quota crosses the floor during a run.

```
/zai-reserve              show the current setting
/zai-reserve 500          set a weekly floor of 500 credits (keeps the mode)
/zai-reserve 500 hard     set the floor and use hard stop
/zai-reserve hard         switch to hard stop, keep the floor
/zai-reserve soft         switch to soft stop, keep the floor
/zai-reserve off          disable the reserve
```

Soft stop is the default; setting `/zai-reserve 500` on its own keeps the
current mode. Use `/zai-reserve off` to disable (0 is not a threshold). The dim
`reserve N` tag in the footer shows the floor and turns warning-colored when
hit. Web tools stay callable, so switch to another model to keep coding. Legacy
token-window plans are unaffected.

## Install

```bash
pi install npm:pi-coding-plans
```

To try it without installing: `pi -e npm:pi-coding-plans`.

## License

MIT
