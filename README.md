# pi-coding-plans

Coding-plan usage and prepaid credit balances in [pi](https://github.com/earendil-works/pi)'s footer — keep an eye on your quota or balance while you work.

```
[zai Pro V3 42% 3h · 11% 6d]
[Kimi Allegretto · auto · 3% 45m · 1% 6d]
[OpenCode Go 30% 3h · 50% 4d · 80% 20d]
[Token Pass 20% 3h · 3% 30d]
[RouterPlus Pass Plus 25% 23h · 40% 20d]
[OpenRouter · $75.25]
```

Each quota window shows how much of the quota is used and when it resets. Colors track your pace, not just the level: green is comfortable, yellow means you're trending toward the cap, red means you'll hit the cap before the reset at your current rate. The OpenRouter row shows your remaining prepaid balance in US dollars: green is comfortable, yellow is below $5, red is exhausted.

## Zero configuration

There is nothing to set up or enable. As soon as a supported provider is configured and a model from its plan is active, the footer row appears; switch to another model and it disappears. Plans you don't use are never shown.

## Supported providers

| pi provider | API key | What you see |
|---|---|---|
| `zai` — ZAI Coding Plan (global) | `ZAI_API_KEY` | 5-hour and weekly quota, plan tier and generation (V1/V2/V3), `peak` tag during weekday peak hours |
| `kimi-coding` — Kimi For Coding | `KIMI_API_KEY` | 5-hour and weekly quota, plan name |
| `opencode-go` — OpenCode Go | `OPENCODE_API_KEY` | 5-hour, weekly and monthly allowance, `peak` tag on DeepSeek models during weekday peak hours (2× allowance multiplier) |
| `vercel-ai-gateway` — Vercel Token Pass | `AI_GATEWAY_API_KEY` or `/login` | Monthly allowance, plus the 5-hour window on Token Pass ($5/month); shown only on featured Token Pass models |
| `routerplus` — RouterPlus Pass | `models.json` provider `apiKey` | Monthly allowance, plus the first-day 20% cap during the first 24 hours, plan tier (`Pass` / `Pass Plus` / `Pass Max`) from the API label; shown only on `deepseek/deepseek-v4.1-flash-1214` |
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

- **soft stop** — a new prompt on the z.ai model is refused at or below the
  floor. The prompt is not sent; re-send it after switching model or lowering
  the reserve. The current run and direct requests such as compaction continue.
  If quota cannot be fetched, soft mode warns and allows the prompt.
- **hard stop** — the same prompt check, plus a fresh quota check before every
  provider request, including compaction and summaries. After a turn it waits
  up to about three seconds for usage to propagate, then fetches with a
  five-second timeout. It refuses new prompts and aborts before the next
  request on a hit **or when quota cannot be verified**. An already-streaming response is not interrupted
  by this check. In the interactive UI, queued messages return to the editor,
  as with Escape.

```
/zai-reserve              show the current setting and usage help
/zai-reserve 500          set a weekly floor of 500 credits (keeps the mode)
/zai-reserve 500 hard     set the floor and use hard stop
/zai-reserve hard         switch to hard stop, keep the floor
/zai-reserve soft         switch to soft stop, keep the floor
/zai-reserve off          disable the reserve
```

Soft stop is the default; setting `/zai-reserve 500` on its own keeps the
current mode. Credits must be a positive whole number; use `off`, not `0`, to
disable. The command is available without an API key, so it can be configured
before login. The dim `reserve N` footer tag turns warning-colored on a hit.

The reserve does not block the web tools themselves, but they still need
available 5-hour credits and any tool-specific allowance. Switch to another
model to keep coding while z.ai prompts are stopped. A successful legacy
`TOKENS_LIMIT` response is not reserve-limited. Quota is account-wide and
updated asynchronously, so even hard mode is a safeguard, not a transactional
guarantee.

## Install

```bash
pi install npm:pi-coding-plans
```

To try it without installing: `pi -e npm:pi-coding-plans`.

## License

MIT
