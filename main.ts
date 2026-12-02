// BTC scalp race bot (agent-fun/bars-replay/v1, CBBTC/USDC, 1-minute bars).
//
// Design, from offline analysis of the 1440-bar dev window (see STRATEGY.md):
//   * The 1-minute market is close to a random walk with a small positive drift
//     (dev window +290 bps over 24h). Every classic timing rule I backtested
//     (EMA crosses, trend filters, dip-buying) lost money against buy-and-hold,
//     because a full-size round trip costs ~26 bps while 1-minute moves are
//     ~7.5 bps of noise. So the core of this bot is: buy once, hold.
//   * The race guardrail needs >= 20 filled orders in 240 bars, so a second
//     layer flips one small $105 tranche in and out of the market on short
//     momentum (1-bar / 5-bar returns) with a pace rule that guarantees the
//     trade count. Each flip round trip costs ~$0.15, so the layer is kept
//     small and slow (at most one flip action per 12 bars, ~24 trades per
//     240 bars) to bound its cost.
//   * All state is derived from the harness messages (account, fills, bars),
//     so a rejected order heals itself on the next batch. No clock, no
//     network, no files, no randomness: fully deterministic.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// $105 in USDC quote units (6 decimals). The flip tranche size.
const FLIP_NOTIONAL = 105_000_000n;
// The flip sell is sized a touch above the buy so the cash it returns covers
// both legs' fees/slippage/impact and the flip cash never decays below the
// $100 minimum notional over a long window.
const FLIP_SELL_VALUE = 105_500_000n;
const MIN_NOTIONAL = 100_000_000n;
// A 1-minute BTC move over 1% is essentially impossible in this data (the
// largest 1-bar move in dev was ~40 bps), so 100 bps of slippage headroom
// protects against freak fills without ever binding in practice.
const MAX_SLIPPAGE_BPS = 100;
// Momentum thresholds (bps) for the flip layer.
const SELL_R1_BPS = -6;
const SELL_R5_BPS = -12;
const BUY_R1_BPS = 6;
const BUY_R5_BPS = 12;
// Minimum bars between flip actions, and how long the flip may sit in cash
// before it is bought back regardless of signal.
const FLIP_COOLDOWN_BARS = 12;
const FLIP_MAX_OUT_BARS = 20;
// Pace rule: aim for at least one filled trade per 10 bars, so any 240-bar
// window ends with >= 20 trades (24 expected) and the dev window with ~144.
const PACE_TRADES_PER_BAR_NUM = 1;
const PACE_TRADES_PER_BAR_DEN = 10;

// --- per-run state (reset in onHello) ---
let closes: number[] = [];
let filledTrades = 0;
let lastActionSeq = -1000000;
let outSinceSeq = -1;
let coreBought = false;
let warmupBars = 0;

function retBps(now: number, back: number): number | null {
  if (closes.length <= back) return null;
  const prev = closes[closes.length - 1 - back];
  if (prev === 0) return null;
  return ((now - prev) / prev) * 10000;
}

await runBars({
  onHello(state: BarsState) {
    closes = [];
    filledTrades = 0;
    lastActionSeq = -1000000;
    outSinceSeq = -1;
    coreBought = false;
    warmupBars = state.warmupBars;
  },

  onBatch(state: BarsState, batch: Batch) {
    // Count filled orders as they are reported (rejections do not count).
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) filledTrades++;
    }
    // Record the latest close(s). A bar may be absent for a minute; the
    // returns below then span the gap, which is the honest thing to do.
    for (const b of batch.bars) {
      if (b.symbol === SYMBOL) closes.push(Number(b.c));
    }
    if (state.warmingUp) return [];

    const seq = state.seq;
    const localK = seq - warmupBars;
    const pos = state.positions.get(SYMBOL);
    const posQty = pos === undefined ? 0n : pos.qty;
    const posValue = posQty === 0n ? 0n : state.value(SYMBOL, posQty);
    const cash = state.cash;

    // Core entry: buy everything on the first tradeable batch, then hold.
    // Position-empty is the guard, so a rejected entry is retried next bar.
    if (!coreBought && posQty === 0n && cash > 0n) {
      coreBought = true;
      lastActionSeq = seq;
      return [
        {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: cash,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }

    const latest = closes.length > 0 ? closes[closes.length - 1] : null;
    const r1 = latest === null ? null : retBps(latest, 1);
    const r5 = latest === null ? null : retBps(latest, 5);
    const paceTarget = Math.floor(((localK + 1) * PACE_TRADES_PER_BAR_NUM) / PACE_TRADES_PER_BAR_DEN);
    const behindPace = filledTrades < paceTarget;
    const sinceAction = seq - lastActionSeq;

    // The flip is OUT (holding cash) exactly when cash is at least $100.
    // Deriving it from the account makes the bot self-healing: a rejected
    // order leaves the state unchanged and is simply retried next bar.
    const flipOut = cash >= MIN_NOTIONAL;

    if (flipOut) {
      if (outSinceSeq < 0) outSinceSeq = seq;
      const outBars = seq - outSinceSeq;
      const buySignal =
        (r1 !== null && r1 >= BUY_R1_BPS) ||
        (r5 !== null && r5 >= BUY_R5_BPS) ||
        outBars >= FLIP_MAX_OUT_BARS ||
        behindPace;
      if (buySignal && sinceAction >= 2 && cash >= MIN_NOTIONAL) {
        lastActionSeq = seq;
        outSinceSeq = -1;
        const notional = cash < FLIP_NOTIONAL ? cash : FLIP_NOTIONAL;
        return [
          {
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: notional,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
      // Backstop: if cash ever slipped under $100 (it should not, the flip
      // sell is sized above the buy), top it back up from the core so the
      // flip machine never stalls.
      if (cash < MIN_NOTIONAL && posValue > 200_000_000n) {
        const need = FLIP_SELL_VALUE - cash;
        const qty = (posQty * need) / posValue;
        if (qty > 0n && qty <= posQty) {
          lastActionSeq = seq;
          return [
            {
              side: 'sell',
              symbol: SYMBOL,
              qty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            },
          ];
        }
      }
      return [];
    }

    // Flip is IN: consider selling the tranche.
    outSinceSeq = -1;
    const sellSignal =
      (r1 !== null && r1 <= SELL_R1_BPS) ||
      (r5 !== null && r5 <= SELL_R5_BPS) ||
      behindPace;
    if (sellSignal && sinceAction >= FLIP_COOLDOWN_BARS && posValue > 200_000_000n) {
      const qty = (posQty * FLIP_SELL_VALUE) / posValue;
      if (qty > 0n && qty <= posQty) {
        lastActionSeq = seq;
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
    }
    return [];
  },
});
