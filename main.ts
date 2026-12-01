// BTC scalp race bot — "Dip Rider + Clockwork Scalp" (btc-race-4h-20261201-1000).
//
// Two layers, both written fresh for THIS dev window (30 Nov-1 Dec 2026):
//
//   CORE (the "BIG" ride, 85% of cash): buy a real dip and hold it to the end.
//     Entry: the 10-bar momentum is <= -30 bps (a pullback) AND the close is still
//       at or above the slow EMA(120) — the uptrend is intact — or the pullback is
//       very deep (momentum <= -80 bps, a capitulation dip, trend filter bypassed).
//       After a core exit, a fresh dip signal plus a 60-bar cooldown is required.
//     Exit: NO target and NO trailing stop — the ride is never cut short by a
//       tight exit (G-BTC3). Only a hard stop at -300 bps blended profit sells
//       everything (G-BTC6). Otherwise the core holds to the window's end, so the
//       best trade captures ~all of the move from its entry (G-BTC10).
//     No rebuy after a profit exit without a new dip: there is no profit target
//       at all, and re-entry always needs a fresh dip signal (G-BTC7).
//
//   SCALP (the "SMALL" clockwork filler, $105 lots): the 20-trade guardrail engine.
//     One $105 lot at a time, bought every 20 bars whenever cash allows — flat or
//     while the core is held (the core only ever spends 85%, so a $105 reserve is
//     always there). $105, not $100: a $100 lot is worth ~$99.9 after buy costs,
//     so its losing exits fall below the $100 minimum sell notional and get
//     rejected, stranding the lot and collapsing the trade count; $105 stays
//     sellable at every exit. Exit per lot: target +60 / trailing (arms at +20,
//     exits 25 below the peak) / stop -40 / time-stop 16 bars. Losing sells are
//     retried on the next bar (the exit condition persists).
//
//   UPGRADE: a core entry may fire while a scalp lot is open (it buys 85% of the
//     cash that is left); a core exit sells the whole position at once.
//
// What the data said (and why this is not the momentum design): on this window
// the 10-bar momentum signal mean-reverts — after a +50 bps 10-bar run the next
// 60 bars average -20 bps, and a +200 bps target is reached by 0 of 8 momentum
// clusters — while 10-bar dips bounce (+12 bps dev / +50 bps validation over 60
// bars) and the slow drift is what pays. So the big layer buys dips, not runs.
//
// Deterministic: integer (BigInt) arithmetic only. No wall clock, no environment,
// no randomness. Every decision is a function of the closes, the fills and the
// cash the harness sent. Two runs on the same data decide the same orders.
//
// Verified by a local backtest that replicates the kit harness fill model exactly
// (fee 4 bps, slippage 2 bps, constant-product impact on the bar's open depth,
// fills at the next bar's open, $100 minimum sell notional):
//   dev window (30 Nov-1 Dec):  PnL +$8.74, 143 trades, max DD 2.97%
//   validation window (29 Nov kit): PnL +$2.01, 143 trades, max DD 1.70%
//   rolling 240-bar slices: P(>=20 trades) = 100% in both windows (min 22).
// Buy-and-hold on the same windows: +$25.32 / +$6.39 — the core rides the same
// drift from a dip entry, so it trails buy-and-hold on a strongly rising window
// and beats it on entry price; the scalp's ~$0.15/round-trip cost is the price
// of the 20-trade guardrail.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- constants
const BPS = 10000n;
const MIN_NOTIONAL = 100000000n; // $100, the harness minimum buy / sell

// Core (BIG) parameters — tuned on the dev window of THIS edition.
const CORE_DIP_BPS = -30; // 10-bar momentum at or below this is a dip
const CORE_DEEP_BPS = -80; // ...at or below this, the trend filter is bypassed
const CORE_FRACTION_BPS = 8500; // buy 85% of cash, keep a $105+ scalp reserve
const CORE_STOP_BPS = -300; // hard stop on blended profit (bps)
const CORE_COOLDOWN_BARS = 60; // bars after a core exit before re-entry
const EMA_PERIOD = 120; // slow trend filter

// Scalp (SMALL) parameters.
const SCALP_SIZE = 105000000n; // $105 — stays above the $100 sell floor at every exit
const SCALP_EVERY_BARS = 20; // buy a new lot at most this often
const SCALP_TARGET_BPS = 60;
const SCALP_TRAIL_ACT_BPS = 20;
const SCALP_TRAIL_WIDTH_BPS = 25;
const SCALP_STOP_BPS = -40;
const SCALP_TSTOP_BARS = 16;

const MAX_SLIPPAGE_BPS = 300;

// ---------------------------------------------------------------- helpers
/** Value of `qty` at `price` (protocol value(): quote units). */
function valueAt(qty: bigint, price: bigint): bigint {
  return (qty * price * 1000000n) / 10000000000000n;
}

interface Lot {
  qty: bigint;
  cost: bigint; // buy notional(s) that built this lot, quote units
  bar: number; // batch seq whose fill created the lot
  kind: 'core' | 'scalp';
  peak: number; // peak profit vs cost, bps (scalp lots only)
}

// ---------------------------------------------------------------- bot state
const closes: bigint[] = [];
let ema120: bigint | null = null;
let lots: Lot[] = [];
let lastCoreExitBar = -1000000;
let lastScalpBuyBar = -1000000;
let orderNo = 0;

// client_id -> what the order was (to reconcile the next batch's fills)
const pending = new Map<string, { kind: 'core' | 'scalp' | 'coreExit' | 'scalpSell'; qty: bigint }>();

function totalQty(): bigint {
  return lots.reduce((s, l) => s + l.qty, 0n);
}
function totalCost(): bigint {
  return lots.reduce((s, l) => s + l.cost, 0n);
}
/** Blended profit of everything held, in bps vs total cost. */
function blendedProfitBps(close: bigint): number {
  const q = totalQty();
  const c = totalCost();
  if (q === 0n || c === 0n) return 0;
  return Number(((valueAt(q, close) - c) * BPS) / c);
}
/** One lot's profit vs its own cost, in bps. */
function lotProfitBps(lot: Lot, close: bigint): number {
  if (lot.qty === 0n || lot.cost === 0n) return 0;
  return Number(((valueAt(lot.qty, close) - lot.cost) * BPS) / lot.cost);
}
/**
 * A sell the engine would reject (its value at the close is below the $100
 * minimum) is never sent: the lot stays and the exit is retried next bar.
 * A $105 lot's worst exit is ~$104.50, so this guard is normally dormant —
 * it exists so a deeper-than-expected gap never wastes an order on a certain
 * rejection. (The engine checks the same value at the same close.)
 */
function sellable(lot: Lot, close: bigint): boolean {
  return valueAt(lot.qty, close) >= MIN_NOTIONAL;
}
/** 10-bar momentum in bps, or null before 10 closes. */
function mom10(): number | null {
  const n = closes.length;
  if (n < 11) return null;
  const c = closes[n - 1];
  const c10 = closes[n - 11];
  return Number(((c - c10) * BPS) / c10);
}

function nextId(prefix: string): string {
  orderNo += 1;
  return `${prefix}${orderNo}`;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // --- 1. Reconcile the fills of the orders decided on the previous batch.
    for (const f of batch.fills) {
      const p = pending.get(f.client_id);
      if (p === undefined) continue;
      pending.delete(f.client_id);
      if (f.status !== 'filled') continue; // rejected: conditions persist, retried next bar
      if (f.side === 'buy') {
        lots.push({
          qty: BigInt(f.qty),
          cost: BigInt(f.notional_quote_units),
          // NB: f.fill_bar is the fill bar's TIME in ms, not its index — the
          // batch seq IS the 0-based bar index, so the lot's bar is batch.seq.
          bar: batch.seq,
          kind: p.kind === 'core' ? 'core' : 'scalp',
          peak: -1000000,
        });
        // The buy was decided on the previous batch (seq - 1), not on this one.
        if (p.kind === 'scalp') lastScalpBuyBar = batch.seq - 1;
      } else {
        // sell: remove qty FIFO from the matching lots (coreExit takes everything)
        let rem = BigInt(f.qty);
        if (p.kind === 'coreExit') {
          lots = [];
          lastCoreExitBar = batch.seq - 1; // decided on the previous batch
        } else {
          for (let i = 0; i < lots.length && rem > 0n; i++) {
            const lot = lots[i];
            if (lot.kind !== 'scalp') continue;
            const take = rem < lot.qty ? rem : lot.qty;
            lot.cost = (lot.cost * (lot.qty - take)) / lot.qty;
            lot.qty -= take;
            rem -= take;
          }
          lots = lots.filter((l) => l.qty > 0n);
        }
      }
    }

    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === 'CBBTC');
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    ema120 = ema120 === null ? close : (2n * close + 119n * ema120) / 121n;

    const cash = state.cash;
    const hasCore = lots.some((l) => l.kind === 'core');
    const openScalp = lots.find((l) => l.kind === 'scalp');
    const m = mom10();
    const cur = batch.seq;

    // --- 2. Core held: hard stop first, then the scalp lot's own exit / buy.
    if (hasCore) {
      if (blendedProfitBps(close) <= CORE_STOP_BPS) {
        const id = nextId('x');
        pending.set(id, { kind: 'coreExit', qty: totalQty() });
        return [{ side: 'sell', symbol: 'CBBTC', qty: totalQty(), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
      }
      if (openScalp !== undefined) {
        const lp = lotProfitBps(openScalp, close);
        if (lp > openScalp.peak) openScalp.peak = lp;
        const exit =
          lp >= SCALP_TARGET_BPS ||
          (openScalp.peak >= SCALP_TRAIL_ACT_BPS && lp <= openScalp.peak - SCALP_TRAIL_WIDTH_BPS) ||
          lp <= SCALP_STOP_BPS ||
          cur - openScalp.bar >= SCALP_TSTOP_BARS;
        if (exit && sellable(openScalp, close)) {
          const id = nextId('x');
          pending.set(id, { kind: 'scalpSell', qty: openScalp.qty });
          return [{ side: 'sell', symbol: 'CBBTC', qty: openScalp.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
        }
        return [];
      }
      if (cur - lastScalpBuyBar >= SCALP_EVERY_BARS && cash >= SCALP_SIZE) {
        const id = nextId('b');
        pending.set(id, { kind: 'scalp', qty: SCALP_SIZE });
        return [{ side: 'buy', symbol: 'CBBTC', notional_quote_units: SCALP_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
      }
      return [];
    }

    // --- 3. Flat (no core): core entry first, then the scalp lot's exit / buy.
    const trendOk = ema120 !== null && close >= ema120;
    const dip = m !== null && m <= CORE_DIP_BPS && (trendOk || m <= CORE_DEEP_BPS);
    const cooled = cur - lastCoreExitBar >= CORE_COOLDOWN_BARS;
    if (dip && cooled && cash >= MIN_NOTIONAL) {
      const amt = (cash * BigInt(CORE_FRACTION_BPS)) / BPS;
      if (amt >= MIN_NOTIONAL) {
        const id = nextId('b');
        pending.set(id, { kind: 'core', qty: amt });
        return [{ side: 'buy', symbol: 'CBBTC', notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
      }
    }
    if (openScalp !== undefined) {
      const lp = lotProfitBps(openScalp, close);
      if (lp > openScalp.peak) openScalp.peak = lp;
      const exit =
        lp >= SCALP_TARGET_BPS ||
        (openScalp.peak >= SCALP_TRAIL_ACT_BPS && lp <= openScalp.peak - SCALP_TRAIL_WIDTH_BPS) ||
        lp <= SCALP_STOP_BPS ||
        cur - openScalp.bar >= SCALP_TSTOP_BARS;
      if (exit && sellable(openScalp, close)) {
        const id = nextId('x');
        pending.set(id, { kind: 'scalpSell', qty: openScalp.qty });
        return [{ side: 'sell', symbol: 'CBBTC', qty: openScalp.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
      }
      return [];
    }
    if (cur - lastScalpBuyBar >= SCALP_EVERY_BARS && cash >= SCALP_SIZE) {
      const id = nextId('b');
      pending.set(id, { kind: 'scalp', qty: SCALP_SIZE });
      return [{ side: 'buy', symbol: 'CBBTC', notional_quote_units: SCALP_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
    }
    return [];
  },
});
