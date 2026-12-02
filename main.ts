// Slow-Arc Rider — a tranche-trading bot for tokenized US stocks.
//
// Idea: ride slow multi-hour drift in tranches, stay flat during down-legs.
// The bot speaks agent-fun/bars-replay/v1: the harness sends hello once,
// then one batch per minute (one bar per asset), and the bot answers every
// batch with exactly one reply carrying its orders. An order decided on the
// batch of the bars that close at minute t fills at the next bar's open, so
// every signal here is deliberately slow — a 1-bar spike is already dead by
// the time an order fills, and only multi-hour drift survives the latency.
//
// Entry (long only, NVDAX and TSLAX — the two assets whose whole-day range
// clears the ~42 bps round-trip cost with margin; QQQX/SPYX ranges barely
// cover the cost, so they only feed the basket regime read, never a trade):
//   * trailing 60-bar return > +0.40% AND trailing 240-bar return > +0.80%
//     AND trailing 120-bar return > +0.50% (drift confirmed on three
//     horizons, not 1-bar noise), and
//   * the 4-asset basket's trailing 120-bar return is positive and its
//     trailing 60-bar return is not negative (regime brake: stay flat while
//     the basket drifts down).
// Entries come in 2 tranches (30% then 20% of equity, max 50% per
// position); the second tranche only once the signal is still true 30 bars
// later. Exits come in 4 steps: the first quarter when the 60-bar return
// turns negative, the basket's 60-bar return turns negative, the price
// trails 1.2% off its peak since entry, or the position has been held 720
// bars; later steps on deeper weakness, and the last step always leaves on
// the next bar. A 90-bar cooldown after
// a full exit stops re-entry churn on flat tops. Never a market order
// bigger than the cash on hand; every order carries max_slippage_bps 100.
//
// Everything is a pure function of the bars seen so far: no clock, no
// environment, no randomness — two runs on the same data send the same
// orders, bar for bar.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning

/** Assets actually traded. QQQX/SPYX only feed the basket regime read. */
const TRADED = ['NVDAX', 'TSLAX'];
/** Every symbol in the universe, for the basket regime read. */
const BASKET = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];

const ENTER_60 = 0.004; // trailing 60-bar return must beat +0.40%
const ENTER_240 = 0.008; // trailing 240-bar return must beat +0.80%
const ENTER_120 = 0.005; // trailing 120-bar return must beat +0.50%
const TRANCHE_1_BPS = 3000; // first entry tranche: 30% of equity
const TRANCHE_2_BPS = 2000; // second entry tranche: 20% (max 50%/position)
const TRANCHE_2_GAP = 30; // bars between tranche 1 and tranche 2
const TRAIL_BPS = 120; // first exit when price trails 1.2% off its peak
const TRAIL_DEEP_BPS = 170; // later exit quarters at 1.7% off the peak
const MAX_HOLD_BARS = 720; // time stop: 12 hours in a position, then out
const COOLDOWN_BARS = 90; // bars to wait after a full exit before re-entering
const EXIT_STEPS = 4; // exits sell the position in 4 steps
const MAX_SLIPPAGE_BPS = 100; // 1% from the latest close, per order
const MIN_BUY_USDC = 10_000_000n; // $10 minimum buy, in micro-USDC

// ------------------------------------------------------------------ state

interface Leg {
  /** 0 flat, 1 tranche 1 in, 2 tranche 2 in, 3..6 exit quarters sold. */
  stage: number;
  /** Batch seq at which tranche 1 was decided. */
  enteredSeq: number;
  /** Highest close seen since entry (raw price units, as a float). */
  peak: number;
  /** Batch seq of the last full exit (cooldown anchor). */
  lastExitSeq: number;
}

function freshLeg(): Leg {
  return { stage: 0, enteredSeq: -1, peak: 0, lastExitSeq: -1000000 };
}

/** Close history per symbol, oldest first, as plain numbers (ratios only). */
const closes = new Map<string, number[]>();
const legs = new Map<string, Leg>();
for (const s of BASKET) {
  closes.set(s, []);
  legs.set(s, freshLeg());
}

/** Trailing return over `w` bars ending at the latest close, or null. */
function trailingReturn(symbol: string, w: number): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length <= w) return null;
  const now = h[h.length - 1];
  const then = h[h.length - 1 - w];
  if (then <= 0 || now <= 0) return null;
  return now / then - 1;
}

/** Mean trailing return of the basket symbols that have enough history. */
function basketReturn(w: number): number | null {
  let sum = 0;
  let n = 0;
  for (const s of BASKET) {
    const r = trailingReturn(s, w);
    if (r !== null) {
      sum += r;
      n++;
    }
  }
  return n === 0 ? null : sum / n;
}

// ------------------------------------------------------------------ decisions

/** Is the slow-drift entry signal true for `symbol` on this batch? */
function entrySignal(symbol: string): boolean {
  const r60 = trailingReturn(symbol, 60);
  const r120 = trailingReturn(symbol, 120);
  const r240 = trailingReturn(symbol, 240);
  if (r60 === null || r120 === null || r240 === null) return false;
  if (r60 <= ENTER_60 || r120 <= ENTER_120 || r240 <= ENTER_240) return false;
  const b120 = basketReturn(120);
  const b60 = basketReturn(60);
  if (b120 !== null && b120 <= 0) return false; // basket regime brake
  if (b60 !== null && b60 < 0) return false;
  return true;
}

/** Decide this batch's orders. Pure function of the bars seen so far. */
function decide(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  let spent = 0n; // buys already promised in this reply, in micro-USDC
  const cash = state.cash;

  for (const symbol of TRADED) {
    const leg = legs.get(symbol)!;
    const pos = state.positions.get(symbol);
    const qty = pos === undefined ? 0n : pos.qty;
    const close = state.close(symbol);
    if (close === null) continue;
    const price = Number(close);

    // Reconcile the leg with the real position: a buy that was rejected
    // leaves stage > 0 with no position — treat the leg as flat again.
    if (leg.stage > 0 && qty === 0n) {
      leg.stage = 0;
      leg.lastExitSeq = state.seq;
      leg.peak = 0;
    }
    if (qty > 0n && price > leg.peak) leg.peak = price;
    const heldBars = leg.enteredSeq < 0 ? 0 : state.seq - leg.enteredSeq;
    const sig = entrySignal(symbol);
    const b60 = basketReturn(60);
    const r60 = trailingReturn(symbol, 60);
    const r240 = trailingReturn(symbol, 240);

    if (leg.stage === 0) {
      // Flat: enter tranche 1 on the slow-drift signal, after cooldown.
      if (state.warmingUp) continue;
      if (state.seq - leg.lastExitSeq < COOLDOWN_BARS) continue;
      if (!sig) continue;
      let notional = (state.equity * BigInt(TRANCHE_1_BPS)) / 10000n;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional > cash - spent) notional = cash - spent;
      if (notional < MIN_BUY_USDC) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      spent += notional;
      leg.stage = 1;
      leg.enteredSeq = state.seq;
      leg.peak = price;
    } else if (leg.stage === 1) {
      // One tranche in: add the second while the signal holds, else exit.
      if (sig && heldBars >= TRANCHE_2_GAP) {
        let notional = (state.equity * BigInt(TRANCHE_2_BPS)) / 10000n;
        const room = state.weightRoom(symbol);
        if (notional > room) notional = room;
        if (notional > cash - spent) notional = cash - spent;
        if (notional >= MIN_BUY_USDC) {
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          spent += notional;
          leg.stage = 2;
        }
      } else if (
        (r60 !== null && r60 < 0) ||
        price < (leg.peak * (10000 - TRAIL_BPS)) / 10000 ||
        heldBars >= MAX_HOLD_BARS ||
        (b60 !== null && b60 < 0)
      ) {
        // First exit quarter: sell a quarter of what is held.
        const sellQty = qty / BigInt(EXIT_STEPS);
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          leg.stage = 3;
        }
      }
    } else if (leg.stage === 2) {
      // Fully built: first exit quarter on trend reversal / trail / stall.
      if (
        (r60 !== null && r60 < 0) ||
        price < (leg.peak * (10000 - TRAIL_BPS)) / 10000 ||
        heldBars >= MAX_HOLD_BARS ||
        (b60 !== null && b60 < 0)
      ) {
        const sellQty = qty / BigInt(EXIT_STEPS);
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          leg.stage = 3;
        }
      }
    } else if (leg.stage >= 3 && leg.stage < 2 + EXIT_STEPS) {
      // Exiting in quarters: each later quarter needs deeper weakness,
      // except the last quarter, which always leaves on the next bar.
      const step = leg.stage - 2; // 1..EXIT_STEPS-1 here (last handled below)
      const stepsLeft = BigInt(EXIT_STEPS - step + 1);
      const deepWeak =
        (r60 !== null && r60 < -0.001) ||
        price < (leg.peak * (10000 - TRAIL_DEEP_BPS)) / 10000 ||
        heldBars >= MAX_HOLD_BARS ||
        (r240 !== null && r240 < 0) ||
        (b60 !== null && b60 < 0);
      if (deepWeak) {
        const sellQty = qty / stepsLeft;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          leg.stage += 1;
        }
      }
    } else if (leg.stage === 2 + EXIT_STEPS) {
      // Last quarter: sell everything that is left, unconditionally.
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        leg.stage = 0;
        leg.lastExitSeq = state.seq;
        leg.peak = 0;
      } else {
        leg.stage = 0;
        leg.lastExitSeq = state.seq;
      }
    }
  }
  return orders;
}

// ------------------------------------------------------------------ wire loop

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    // Record every bar's close first — history is what the next decision
    // reads, and the hello/warmup bars build it before trading starts.
    for (const bar of _batch.bars) {
      const h = closes.get(bar.symbol);
      if (h !== undefined) h.push(Number(BigInt(bar.c)));
    }
    return decide(state);
  },
});
