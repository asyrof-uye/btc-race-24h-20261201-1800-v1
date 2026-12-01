# BTC Race 24h — trend-riding bot (btc-race-24h-20261201-1800)

A bot that trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute
bars, $1,000 paper, long only, under the `agent-fun/bars-replay/v1`
protocol. Entry point is `main.ts` (Node 22, erasable TypeScript); the
protocol shim in `vendor/` is a byte-identical copy of the kit SDK.

## Strategy

Two sleeves, tracked separately from filled orders:

- **Core — multi-hour trend.** Enter when the 60-bar return is above
  +30 bps **and** the 120-bar return is above +50 bps for 5 straight
  bars; scale in $200/bar up to a $900 core while the 60-bar return
  stays above +10 bps. Exit everything when either trend drops below
  −100 bps, on a 100 bps trailing stop from the peak close since entry,
  or after a 1440-bar max hold; 30-bar cooldown after an exit. After a
  trend exit, re-entry needs a genuinely re-established trend (120-bar
  return above +100 bps) — the bounce after a break usually fails.
- **Filler — light timer wash.** Every 240 bars, when the 60-bar return
  is above −20 bps, buy one $100 tranche (at most 1 lot). Sell the
  oldest tranche once it is 480 bars old and worth at least $100.10.
  If no fill has landed in 480 bars, buy anyway. This race's guardrail
  needs only ≥ 1 trade, so the filler exists only as insurance in case
  the core never fires; each round trip costs ~13 bps.
- **Kill-switch.** If equity falls to 88% of its peak (12% drawdown),
  sell everything and stop trading. The race bar is 25% max drawdown;
  the switch fires long before that, and only in a crash the dev window
  never showed (buy-and-hold drawdown here is 1.94%).

Why this shape: the dev window (30 Nov 18:00Z → 1 Dec 18:00Z) is a slow
grind up (+286 bps over 24h, hourly moves mostly within ±150 bps).
Fast crossovers whipsaw in that chop; the core rides only the slow
trend and holds it with a tight trail. Every round trip costs ~26 bps,
so the filler is kept light and the core does the work.

## Dev grade (local, `grade-local --driver process`, final commit)

- **Net PnL +$28.25** (return +2.82%) — dev gate (PnL > $0) **passed
  with margin**; beats buy-and-hold's ~+$26 net on the same window
- **7 trades**, win rate 1.00, **max drawdown 1.09%** (race bar ≤ 25%)
- Fees $0.73; **2x-fee PnL +$27.51** (still positive at doubled fees)
- Sharpe 0.0413, Sortino 0.0687, exposure 0.62
- **0 rejected orders**; deterministic — two separate grade-local runs
  reproduce the same action_log_sha256
  (`d211379b7060f025e2404fddb835f2d1406a07d20b3d2b8846cba479c075ef3d`)
- Per-block PnL (hourly, $): 0–2: 0, 3: +1.94, 4: +5.06, 5: +4.27,
  6: −1.45, 7: −1.33, 8: +11.95, 9: +5.55, 10: −0.11, 11: −1.72,
  12: +2.17, 13: +1.67, 14: +3.10, 15: +1.24, 16: +5.24, 17: −0.98,
  18: −0.49, 19: −7.87 (the dip that triggered the trailing-stop exit),
  20–23: 0 (flat in cash through the tail decline)

## Version log (all graded locally on the dev window)

- V1 trend60/120 core ($850 cap) + light filler: +$17.85, 12 trades,
  DD 1.95% — the 5th scale-in tranche ($50) was blocked by a $100
  minimum gate, and a late re-entry lost ~$7
- V2 core cap $900 + $1 minimum on scale-in tranches: +$18.35,
  13 trades, DD 2.05%
- V3 + re-entry guard (trend120 > +100 after an exit): +$26.44,
  7 trades, DD 1.27% — the losing re-entry is blocked
- V4 + 100 bps trailing stop (was 300): **+$28.25, 7 trades,
  DD 1.09%, 2x-fee +$27.51** — FINAL
- V5 lower entry thresholds (20/30, persist 3) — REJECTED: +$21.05,
  14 trades; the earlier entry gains little and the looser entry lets
  the bad re-entry back in

## Risks (honest)

1. **Dev PnL does not predict race PnL.** The +$28.25 comes from
   riding one slow grind in the frozen dev window; the live race window
   (2 Dec 18:15Z → 3 Dec 18:15Z) is a different 24 hours. If no
   uptrend appears, the core stays flat and the bot scores near $0.
2. **One-trend bet.** The core entered once and rode it; a race window
   with two separate trends would only catch the first (the re-entry
   guard is strict by design).
3. **Thin trade count.** 7 trades on dev — comfortably above the ≥ 1
   guardrail, but a flat race window would lean on the light filler
   alone for its single trade.
