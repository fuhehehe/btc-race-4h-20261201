# Strategy

## What the dev data says

Offline analysis of the 1440-bar dev window (`dataset/bars/CBBTC.ndjson.gz`):

- Price rose from $59,207 to $60,925 (+290 bps). 1-minute close-to-close
  returns: mean +0.20 bps, sd 7.5 bps; 113 of 1439 bars flat.
- 1-bar return autocorrelation +0.108 (weak momentum); 30-bar forward returns
  after any signal bucket (dip, rally, deviation from EMA60) are +2 to +13 bps
  — i.e. no signal beats the ~12 bps cost of a minimum-size round trip
  (4 bps fee + 2 bps slippage each way, plus impact).
- A full-size round trip costs ~26 bps. Buy-and-hold on dev: **+$25.32**
  (verified against `grade-local`, which reports $25.315108 — my offline
  simulator matches the harness to the cent).

## What lost money (all backtested with a fill simulator calibrated to the cent)

- EMA crosses (5/13, 8/21, 12/26, with TP/SL): −$19 to −$25, 46–68 trades.
  Whipsaw + costs.
- Single-tranche trend filters (EMA20–240): −$20 to −$188.
- Dip-buying (buy −20/−30 bps below EMA20): −$12 to −$42.
- Trailing-stop exits from a hold: −$17 worst 4h block vs −$7 for holding.
- Breakout (N-bar return + trailing stop): best +$9.34, but only 5 trades
  in 24h — far under the race guardrail.

## This bot

1. **Core: buy 100% on the first tradeable bar and hold.** Captures the drift
   with exactly one round trip of costs.
2. **Flip layer: one $105 tranche.** Sells it when the 1-bar return ≤ −6 bps
   or the 5-bar return ≤ −12 bps; buys it back when the 1-bar return ≥ +6 bps
   or the 5-bar return ≥ +12 bps, or after 20 bars out, or when behind pace.
   At most one flip action per 12 bars. The sell is sized $105.50 (a touch
   above the $105 buy) so the cash it returns covers both legs' costs and the
   flip never decays below the $100 minimum notional.
3. **Pace rule: at least 1 filled trade per 10 bars.** Guarantees ≥ 20 trades
   in any 240-bar race window (24 expected) at a bounded cost (~$0.15 per
   flip round trip, ~$1.80 per race window).
4. **Self-healing state.** Flip IN/OUT is derived from the account cash each
   batch, not from remembered orders, so a rejected order is simply retried
   next bar. No clock, no network, no files outside the repo, no randomness —
   two runs on the same data produce identical orders.

## Offline expectations (simulator, per 240-bar block)

- Mean PnL per 4h block: ~$0.02; worst block −$7.14; best +$11.70.
- Trades per block: 23–25 (guardrail: ≥ 20). Max drawdown ≤ 3.6%.
- Full dev window: ~+$15.8, ~143 trades, max drawdown ~3.5%.
