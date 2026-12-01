// BTC race bot — 24h (btc-race-24h-20261201-1800), dev window 30 Nov 18:00Z -> 1 Dec 18:00Z.
//
// Two sleeves, tracked separately from FILLED orders (client_id tags), on
// $1,000 paper, cbBTC 1-minute bars, fills at the next bar's open.
//
// The dev window is a slow grind up: +286 bps over 24h, hourly moves mostly
// within +/-150 bps, buy-and-hold max drawdown only 194 bps. No big rally
// like the 4h race's dev window — the money here is in riding the slow trend
// with a big core and paying as little churn as possible. Every round trip
// costs ~26 bps, and this race's guardrail needs only >= 1 trade (not 20
// per 240 bars), so the filler is kept LIGHT: it exists only to guarantee
// at least one trade if the trend core never fires.
//
//   CORE — multi-hour trend. Trend60 = 60-bar return, trend120 = 120-bar
//     return. Enter when trend60 > +30 bps AND trend120 > +50 bps for 5
//     straight bars (the persistence filter: a 1-bar spike in chop is not
//     an entry — the real grind holds both > +30/+50 for 84 bars straight);
//     scale in $200/bar up to a $900 core while trend60 stays > +10 bps.
//     Sell everything when trend60 or trend120 drops below -100 bps, on a
//     100 bps trailing stop from the peak close since entry, or after a
//     1440-bar max hold. 30-bar cooldown after an exit. The tight trail
//     exits a dip early (the dev window's -98 bps hour cost $9.67 at a
//     300 bps trail, $7.87 at 100 bps); the grind's pullbacks stay under
//     100 bps, so it does not dump the rally early.
//     After a trend exit, re-entry needs a genuinely re-established trend
//     (trend120 > +100 bps): the bounce after a break usually fails, and
//     the dev window's one re-entry attempt lost ~$7.
//   FILLER — light timer wash, trend-gated. Every 240 bars, when trend60 >
//     -20 bps, buy one $100 tranche (sleeve holds at most 1 lot). Sell the
//     oldest tranche once it is 480 bars old, but only when the tranche
//     itself is worth >= $100.10 (a lot that dipped under $100 gets its
//     sell rejected every bar unless it empties the position). Staleness:
//     if no fill has landed in 480 bars, the filler buys anyway — this caps
//     any stall and guarantees >= 1 trade even in a window where the core
//     never fires.
//   KILL-SWITCH — drawdown guard. If equity falls to 88% of its peak
//     (12% drawdown), sell everything and stop trading for the rest of the
//     window. The race bar is 25% max drawdown; the switch fires long
//     before that, and only in a crash the dev window never showed
//     (buy-and-hold drawdown here is 1.94%).
//
// Deterministic: float64 trend math on closes, BigInt amounts, no network,
// no wall clock, no files, no randomness — two runs on the same bars emit
// identical orders.
import { runBars } from "./vendor/makefun-bars.ts";
import type {
  BarsState,
  Batch,
  OrderInput,
} from "./vendor/makefun-bars.ts";

const SYM = "CBBTC";
const U = 1_000_000n; // micro-USDC per USD
const CORE_TRANCHE = 200n * U; // $200 per core buy
const CORE_CAP = 900n * U; // $900 core cap (leaves $100 filler; 5th tranche is $100)
const FULL = 1_000n * U; // $1,000 full position
const FILLER_TRANCHE = 100n * U; // $100 per filler buy (min notional)
const FILLER_LOTS = 1; // sleeve holds at most 1 lot (~$100) — LIGHT
const FILLER_SELL = 110n * U; // $110 filler sell tranche
const ENTER_FAST = 30; // enter when 60-bar return > +30 bps
const ENTER_SLOW = 50; // ... and 120-bar return > +50 bps
const ADD_FAST = 10; // keep scaling in while 60-bar return > +10 bps
const EXIT_FAST = -100; // exit when 60-bar return < -100 bps
const EXIT_SLOW = -100; // ... or 120-bar return < -100 bps
const TRAIL_BPS = 100;
const MAX_HOLD = 1440; // no forced exit inside the window; trail/trend exits rule
const COOL = 30;
const PERSIST_UP = 5; // enter only after 5 straight bars of up-trend
const FILLER_EVERY = 240; // filler buy every 240 bars (LIGHT)
const FILLER_HOLD = 480; // sell a filler tranche once 480 bars old
const FILLER_GATE = -20; // filler only when 60-bar return > -20 bps
const FILLER_SELL_MIN = 100100000n; // a sell must be worth >= $100.10
const STALE_BARS = 480; // if no fill in 480 bars, filler buys anyway
const KILL_DD_BPS = 1200; // kill-switch: 12% drawdown from peak equity

// Price history (closes), oldest first; trend windows read back from it.
const hist: number[] = [];

function trendBps(barsBack: number): number | null {
  const n = hist.length;
  if (n <= barsBack) return null;
  const now = hist[n - 1];
  const then = hist[n - 1 - barsBack];
  if (then === 0) return null;
  return (now / then - 1) * 10000;
}

// Sleeve tracking, rebuilt from filled orders (client_id tags).
let coreQty = 0n;
let fillerQty = 0n;
let coolUntil = -1;
let peakClose: number | null = null;
let peakEquity = 1000n * U;
let entryBar = -1;
let killed = false;
let exitedOnce = false; // after a trend exit, re-entry needs a stronger trend
let nCore = 0;
let nFill = 0;
let nFillSell = 0;
let nExit = 0;
// Filler tranches in buy order: {qty, bar} — the oldest is sold first.
const fillerLots: { qty: bigint; bar: number }[] = [];
let fillSellCoolUntil = -1;
let upRun = 0; // consecutive bars with the up-trend entry condition true
let lastFillBar = -1;

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const k = state.seq;
  const bar = state.latest.get(SYM);
  if (bar === undefined) return [];

  // Fold filled orders from the previous batch (fills land at this bar's open).
  // Rejected orders carry no qty change and are ignored.
  for (const f of batch.fills) {
    if (f.status !== "filled") continue;
    lastFillBar = k;
    const id = f.client_id;
    const q = BigInt(f.qty);
    if (id.startsWith("c")) {
      coreQty += f.side === "buy" ? q : -q;
    } else if (id.startsWith("f")) {
      if (f.side === "buy") {
        fillerQty += q;
        fillerLots.push({ qty: q, bar: k });
      } else {
        fillerQty -= q;
        // Remove the sold qty from the oldest lots first.
        let left = q;
        while (left > 0n && fillerLots.length > 0) {
          const lot = fillerLots[0];
          if (lot.qty <= left) {
            left -= lot.qty;
            fillerLots.shift();
          } else {
            lot.qty -= left;
            left = 0n;
          }
        }
      }
    } else if (id.startsWith("x")) {
      coreQty = 0n;
      fillerQty = 0n;
      fillerLots.length = 0;
    }
  }
  if (coreQty < 0n) coreQty = 0n;
  if (fillerQty < 0n) fillerQty = 0n;

  const close = Number(bar.c);
  const pos = state.positions.get(SYM);
  const totalQty = pos === undefined ? 0n : pos.qty;
  const totalVal = state.value(SYM, totalQty);
  if (totalQty === 0n) {
    coreQty = 0n;
    fillerQty = 0n;
    fillerLots.length = 0;
  }

  hist.push(close);

  // --- kill-switch: 12% drawdown from peak equity -> flatten and halt ---
  if (state.equity > peakEquity) peakEquity = state.equity;
  if (!killed && peakEquity > 0n && state.equity * 10000n < peakEquity * BigInt(10000 - KILL_DD_BPS)) {
    killed = true;
    if (totalQty > 0n) {
      nExit += 1;
      return [
        {
          client_id: `x${nExit}`,
          side: "sell",
          symbol: SYM,
          qty: totalQty,
          max_slippage_bps: 100,
        },
      ];
    }
    return [];
  }
  if (killed) return [];

  const t60 = trendBps(60);
  const t120 = trendBps(120);

  // --- core exit (sell everything) ---
  if (totalQty > 0n && coreQty > 0n) {
    if (peakClose === null || close > peakClose) peakClose = close;
    let exitNow = false;
    if (t60 !== null && t60 < EXIT_FAST) exitNow = true;
    if (t120 !== null && t120 < EXIT_SLOW) exitNow = true;
    if (peakClose !== null && close <= peakClose * (1 - TRAIL_BPS / 10000))
      exitNow = true;
    if (entryBar >= 0 && k - entryBar >= MAX_HOLD) exitNow = true;
    if (exitNow) {
      coolUntil = k + COOL;
      peakClose = null;
      entryBar = -1;
      upRun = 0;
      exitedOnce = true;
      nExit += 1;
      return [
        {
          client_id: `x${nExit}`,
          side: "sell",
          symbol: SYM,
          qty: totalQty,
          max_slippage_bps: 100,
        },
      ];
    }
  }

  // --- core entry / scale-in ---
  // The up-trend must persist: a 1-bar spike in chop is not an entry. The
  // real grind holds t60 > +30 and t120 > +50 for 84 bars straight.
  const trendingUp =
    t60 !== null && t120 !== null && t60 > ENTER_FAST && t120 > ENTER_SLOW;
  upRun = trendingUp ? upRun + 1 : 0;
  const stillUp = t60 !== null && t60 > ADD_FAST;
  // After a trend exit, the bounce often fails: re-entry needs a genuinely
  // re-established trend (t120 > +100), not the same weak threshold.
  const reentryOk = !exitedOnce || (t120 !== null && t120 > 100);
  if (k > coolUntil && ((trendingUp && upRun >= PERSIST_UP && reentryOk) || (coreQty > 0n && stillUp))) {
    const coreVal = state.value(SYM, coreQty);
    if (coreVal < CORE_CAP && totalVal < FULL - U) {
      let amt = CORE_CAP - coreVal;
      if (amt > CORE_TRANCHE) amt = CORE_TRANCHE;
      if (amt > state.cash) amt = state.cash;
      // A buy's minimum is $1, so the last scale-in tranche may be small
      // ($100 to reach a $900 cap) — do not block it on the $100 filler size.
      if (amt >= U) {
        if (entryBar < 0) {
          entryBar = k;
          peakClose = close;
        }
        nCore += 1;
        return [
          {
            client_id: `c${nCore}`,
            side: "buy",
            symbol: SYM,
            notional_quote_units: amt,
            max_slippage_bps: 100,
          },
        ];
      }
    }
  }

  // --- filler: LIGHT timer buy every 240 bars (trend-gated, or when no fill
  // has landed in 480 bars), sell oldest at 480 bars ---
  // The 24h guardrail needs only >= 1 trade, so the filler exists only as
  // insurance: a few $100 round trips, each ~13 bps, in case the core never
  // fires. It never strands the core: one lot max, $100, bought only when
  // the core leaves room.
  const stale = lastFillBar < 0 ? k >= STALE_BARS : k - lastFillBar >= STALE_BARS;
  if ((t60 !== null && t60 > FILLER_GATE) || stale) {
    if (
      k % FILLER_EVERY === 0 &&
      fillerLots.length < FILLER_LOTS &&
      totalVal < FULL - U
    ) {
      let amt = FILLER_TRANCHE;
      if (amt > state.cash) amt = state.cash;
      if (amt >= FILLER_TRANCHE) {
        nFill += 1;
        return [
          {
            client_id: `f${nFill}`,
            side: "buy",
            symbol: SYM,
            notional_quote_units: amt,
            max_slippage_bps: 100,
          },
        ];
      }
    }
  }
  if (fillerQty > 0n && fillerLots.length > 0 && k > fillSellCoolUntil) {
    const oldest = fillerLots[0];
    if (k - oldest.bar >= FILLER_HOLD) {
      const val = state.value(SYM, fillerQty);
      if (val > 0n) {
        // Sell ~$110 of value; only when the tranche itself is worth
        // >= $100.10, so a lone lot that dipped under $100 is not sold
        // into a below-minimum rejection every bar.
        let q = (fillerQty * FILLER_SELL + val - 1n) / val;
        if (q > fillerQty) q = fillerQty;
        const qVal = state.value(SYM, q);
        if (qVal >= FILLER_SELL_MIN) {
          nFillSell += 1;
          fillSellCoolUntil = k + FILLER_EVERY;
          return [
            {
              client_id: `f${nFillSell}s`,
              side: "sell",
              symbol: SYM,
              qty: q,
              max_slippage_bps: 100,
            },
          ];
        }
      }
    }
  }

  return [];
}

runBars({ onBatch });
