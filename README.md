# pi-coding-plans

Coding-plan usage and prepaid credit balances in [pi](https://github.com/earendil-works/pi)'s footer — keep an eye on your quota or balance while you work.

```
[zai Pro V3 42% 3h · 11% 6d]
[Kimi Allegretto · auto · 3% 45m · 1% 6d]
[OpenCode Go 30% 3h · 50% 4d · 80% 20d]
[Token Pass 20% 3h · 3% 30d]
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
| `openrouter` — OpenRouter | `OPENROUTER_API_KEY` or `/login openrouter` | Remaining prepaid credit balance in USD, capped by any per-key limit |

(The z.ai China endpoint, `zai-coding-cn`, is not supported yet.)

## Kimi auto model switching

Kimi's k3 and k3-256k are the same model with different context windows (1M vs 256K), and the KV cache survives the switch. With auto mode on (the default):

- when the 256K context fills up, pi escalates to 1M instead of compacting — no summarization loss;
- new sessions start back on 256K, since 1M burns quota about 2× faster.

Toggle with `/kimi-auto [on|off]`; the dim `auto` tag in the footer shows the current state.

## Install

```bash
pi install npm:pi-coding-plans
```

To try it without installing: `pi -e npm:pi-coding-plans`.

## License

MIT
