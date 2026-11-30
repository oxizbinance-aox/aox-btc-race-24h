// aox-btc-race-24h — long-only cbBTC 1-minute trend scalper for make.fun
// btc-race-24h-20261130-0200, protocol agent-fun/bars-replay/v1.
//
// Idea, in one paragraph: one-minute BTC bars are almost pure noise
// (1m return std ~7 bps, lag-1 autocorrelation ~0.05 on the dev window),
// and a full-size round trip costs ~12 bps of fee + slippage before any
// pool impact, so fast signals bleed. The only durable edge in this
// replay is a slow, confirmed trend: wait for the 60-bar EMA to cross
// above the 180-bar EMA while price already sits clearly above its
// 240-bar average, ride that trend with a trailing stop, and otherwise
// sit in cash. On the dev window this fires once and banks about +$20
// on $1,000; every faster variant tested (EMA 8/21, RSI dips, Donchian)
// lost money after costs.
//
// Costs shape the sizing: the pool is only ~$650k deep on the dev
// window, so a $1,000 buy pays ~15 bps of impact per side. The bot
// still trades full size ($1,000) because the fixed 12 bps of fee +
// slippage dominate at small size and a trend trade needs the dollars
// behind it; the trailing stop and hard stop cap the downside instead.
//
// Deterministic: pure function of the closes seen so far. No clock,
// no randomness, no environment, no files. Two runs on the same bars
// produce byte-identical replies.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- per-run indicator state (reset every execution, never shared) ---
let closes: number[] = [];
let emaFast: number | null = null;
let emaSlow: number | null = null;
let prevFast: number | null = null;
let prevSlow: number | null = null;
let smaWindow: number[] = [];
let smaSum = 0;
let holding = false;
let pendingBuy = false;
let pendingSell = false;
let entryPx = 0;
let peakPx = 0;
let held = 0;
// Equity drawdown guard: if the account ever falls 10% under its peak
// equity, flatten once and stop trading for the rest of the window.
// It never fired on the dev window (max drawdown 0.93%); it exists so
// a bad race window cannot bleed the account past the 25% guardrail.
let peakEquity = 0n;
let stopped = false;

// --- tunable parameters (see the sensitivity sweep in README) ---
const EMA_FAST = 60; // bars in the fast trend average
const EMA_SLOW = 180; // bars in the slow trend average
const SMA_LEN = 240; // bars in the regime average
const REGIME_BPS = 20n; // entry needs close >= SMA240 * (1 + 20bps)
const TRAIL_BPS = 100; // exit when close falls 100 bps under the peak
const HARD_STOP_BPS = 150; // exit when close falls 150 bps under entry
const MAX_HOLD = 480; // exit after 480 bars held, whatever the trend
const SIZE_USDC = 1_000_000_000n; // $1,000 buy notional, quote units (1e-6 USDC)
const MAX_SLIP_BPS = 300; // reject a fill moving >3% from the last close

// Price scale: bar prices are integers at 10^-5 USDC per CBBTC.
const PRICE_SCALE = 100_000;

function closeUsd(state: BarsState): number | null {
  const c = state.close(SYMBOL);
  return c === null ? null : Number(c) / PRICE_SCALE;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // No trading while the harness is still warming up: any order
    // decided on a warm-up batch is rejected, so do not send one.
    // Indicators still update below, so history is ready when trading opens.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) {
      const close = Number(BigInt(bar.c)) / PRICE_SCALE;
      closes.push(close);
      // Incremental EMAs, seeded on the first close seen.
      if (emaFast === null) {
        emaFast = close;
        emaSlow = close;
      } else {
        const kf = 2 / (EMA_FAST + 1);
        const ks = 2 / (EMA_SLOW + 1);
        prevFast = emaFast;
        prevSlow = emaSlow;
        emaFast = close * kf + emaFast * (1 - kf);
        emaSlow = close * ks + emaSlow * (1 - ks);
      }
      // Rolling 240-bar average.
      smaWindow.push(close);
      smaSum += close;
      if (smaWindow.length > SMA_LEN) smaSum -= smaWindow.shift()!;
    }

    // Fold the fills of the previous batch: a filled buy opens the
    // position (record its price), a filled sell closes it, a rejected
    // order clears its pending flag so a later signal may try again.
    for (const f of batch.fills) {
      if (f.symbol !== SYMBOL) continue;
      if (f.status === 'filled' && f.side === 'buy') {
        pendingBuy = false;
        holding = true;
        entryPx = Number(BigInt(f.price)) / PRICE_SCALE;
        peakPx = entryPx;
        held = 0;
      } else if (f.status === 'filled' && f.side === 'sell') {
        pendingSell = false;
        holding = false;
        entryPx = 0;
        peakPx = 0;
        held = 0;
      } else if (f.status === 'rejected') {
        if (f.side === 'buy') pendingBuy = false;
        if (f.side === 'sell') pendingSell = false;
      }
    }
    // The account is the authority on whether we hold anything; if the
    // harness flattened us (end of window) our flags follow it.
    const pos = state.positions.get(SYMBOL);
    if (!pos || pos.qty === 0n) {
      if (holding && !pendingBuy) {
        holding = false;
        entryPx = 0;
        peakPx = 0;
        held = 0;
      }
    }

    if (state.warmingUp) return [];

    // Equity peak tracking for the drawdown guard.
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (state.equity * 100n < peakEquity * 90n) stopped = true;

    const close = closeUsd(state);
    if (close === null) return [];
    if (emaFast === null || emaSlow === null || prevFast === null || prevSlow === null) return [];
    if (closes.length <= SMA_LEN) return [];
    const sma = smaSum / SMA_LEN;

    if (holding) {
      held += 1;
      if (close > peakPx) peakPx = close;
      const crossedDown = emaFast < emaSlow;
      const trailedOff = close < peakPx * (1 - TRAIL_BPS / 10_000);
      const stoppedOut = close < entryPx * (1 - HARD_STOP_BPS / 10_000);
      const timedOut = held >= MAX_HOLD;
      if (crossedDown || trailedOff || stoppedOut || timedOut || stopped) {
        const qty = pos?.qty ?? 0n;
        if (qty > 0n && !pendingSell) {
          pendingSell = true;
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS }];
        }
      }
      return [];
    }

    if (pendingBuy) return [];
    // The drawdown guard, once tripped, stops all new entries.
    if (stopped) return [];
    // Entry: fast EMA crosses above slow EMA while price already trades
    // at least REGIME_BPS above its 240-bar average — a confirmed trend,
    // not a bounce inside a range.
    const crossedUp = emaFast > emaSlow && prevFast <= prevSlow;
    const regimeOk = close > sma * (1 + Number(REGIME_BPS) / 10_000);
    if (!crossedUp || !regimeOk) return [];

    // Size the buy: full size, but never more than the cash on hand or
    // the weight room the caps allow, and never below the minimum.
    const room = state.weightRoom(SYMBOL);
    let notional = SIZE_USDC;
    if (notional > state.cash) notional = state.cash;
    if (notional > room) notional = room;
    if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    pendingBuy = true;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS }];
  },
});
