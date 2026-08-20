# pi-coding-plans

Coding-plan usage in [pi](https://github.com/earendil-works/pi)'s footer — keep an eye on your subscription quota while you work.

```
[zai Pro 42% 3h · 11% 6d]
[Kimi Allegretto · auto · 3% 45m · 1% 6d]
```

Each window shows how much of the quota is used and when it resets. Colors track your pace, not just the level: green is comfortable, yellow means you're trending toward the cap, red means you'll hit the cap before the reset at your current rate.

The row appears only while a model from that plan is active — plans you don't use are never shown, and there is nothing to configure. Switching models swaps the row instantly (a dim `…` placeholder covers a plan's first fetch), and each plan remembers its recent data, so cycling between providers never refetches more often than the usual once-a-minute poll.

## Supported plans

| Plan | What you see |
|---|---|
| [z.ai GLM Coding Plan](https://z.ai/subscribe) | 5-hour and weekly prompt quota, plan tier, `peak` tag during weekday peak hours |
| [Kimi Code](https://www.kimi.com/code) | 5-hour and weekly quota, plan name, `peak` tag during weekday peak hours |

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
