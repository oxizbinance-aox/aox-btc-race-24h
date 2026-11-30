# aox-btc-race-24h — a slow-trend cbBTC scalper

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/oxizbinance-aox/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/oxizbinance-aox/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

Entry for the make.fun bounty [`btc-race-24h-20261130-0200`](https://make.fun/bounty/btc-race-24h-20261130-0200) — race a trading bot live for 24 hours on Coinbase Wrapped BTC (cbBTC) 1-minute bars, $1,000 of paper money, highest net PnL wins.

## What the bot does

`main.ts` is a long-only trend scalper that speaks `agent-fun/bars-replay/v1`
through the kit's SDK shim (`vendor/makefun-bars.ts`, copied unchanged).
On every 1-minute bar it:

1. **Enters** when the 60-bar EMA crosses above the 180-bar EMA **and**
   the close is at least 20 bps above its 240-bar average — a confirmed
   trend, not a bounce inside a range. It buys $1,000 (full size).
2. **Exits** on the first of: the fast EMA crossing back under the slow
   one, the close falling 100 bps under the position's peak (trailing
   stop), the close falling 150 bps under the entry (hard stop), or 480
   bars held. It sells the whole position.
3. **Otherwise sits in cash.** No signal, no trade. Cash earns nothing,
   but a bad trade costs ~12 bps of fee + slippage before pool impact,
   so waiting is the profitable default. An equity drawdown guard
   flattens the position and stops all entries if equity ever falls
   10% under its peak (it never fired on the dev window).

There is no clock, no randomness, no network, no file access. The bot
is a pure function of the closes it has seen, so two runs on the same
bars answer byte-identically.

## Why slow, not fast

The dev window (1,440 one-minute bars, 28–29 Nov 2026) is almost pure
noise at the 1-minute scale: return std ~7 bps, lag-1 autocorrelation
~0.05, and 348 of 1,439 bars are flat. A full-size round trip costs
about 12 bps of fee + slippage plus ~15 bps of pool impact per side at
the window's ~$650k depth. Every fast variant I tested lost money
after costs:

| idea | trades | net PnL (after all costs) |
| --- | --- | --- |
| EMA 8/21 cross | 62 | negative |
| RSI dip-buying | 35–43 | −$10 to −$13 |
| Donchian breakout | 30–98 | −$1.6 to +$4.8 |
| **EMA 60/180 + regime filter (this bot)** | **2** | **+$19.95** |

The window holds exactly two real trend episodes; the bot catches the
big one and skips the weak one. That is the whole edge, and it is
deliberate: few, large, confirmed moves beat many small noisy ones
when every trade pays 12+ bps to enter and exit.

## Dev-window result (official local grade)

Graded with the kit's own harness
(`makefun grade-local --kit <kit> --bot <repo> --driver process`):

- Net PnL: **+$19.95** on $1,000 (gate needs > $0); return +1.99%.
- Trades: 2 (one round trip), 0 rejected, fees $0.81.
- Max drawdown: 0.93% (guardrail allows 25%).
- Even with every fee doubled the net PnL stays +$19.13.
- Split-half: first 720 bars $0.00 (no trade — the weak rise is
  filtered out), last 720 bars +$19.95.
- Sensitivity: every tunable parameter moved ±20% keeps PnL above $0
  (worst case: trailing stop −20% → +$2.73; all others +$12 to +$20).

## Files

- `main.ts` — the bot (Node 22, stdlib + vendored SDK only).
- `vendor/makefun-bars.ts` — the kit's official bars-replay shim,
  copied byte-for-byte, unchanged.
- `LICENSE` — MIT.

## Run it locally

```sh
node main.ts
```

It reads NDJSON (`hello`, `batch`, `done`) on stdin and writes one
`reply` per batch on stdout, exactly as the grader does.
