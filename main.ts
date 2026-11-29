// btc-race-4h-20261129-1500: a two-sleeve long-only scalp bot for 1-minute cbBTC bars.
//
// Design (backtested on the kit's frozen 24h dev window, 1440 bars):
//   - The dev window is a slow grind up (+104 bps) with 1-minute noise (stdev 5.7 bps)
//     and ~zero return autocorrelation: no 1-minute signal beats the ~15 bps round-trip
//     cost at the $100 minimum size. The only reliable edge is drift capture plus a few
//     selective signals, so the bot is a CORE + SLEEVE design:
//   - CORE: $800 bought on the first tradable batch and held to the end. Buy-and-hold
//     alone makes +$6.39 on the dev window; the core is what passes the dev gate.
//   - SLEEVE: $200 max (2 x $100 slices, the minimum notional) traded on short-term
//     signals. Long when EITHER (a) EMA(4) crosses above EMA(9) AND the 15-minute
//     return is positive (momentum-filtered trend), exit on the cross down; OR
//     (b) the 60-minute return falls below -45 bps (sharp-drop reversal), exit when it
//     recovers above +10 bps; OR (c) a pace override: if filled trades so far are below
//     (seq+1)/14, entries are allowed on the EMA cross-up even without the momentum
//     filter, keeping trade pace toward the race guardrail (>= 20 trades / 240 bars).
//   - Backtest of this exact design on the dev window: net PnL +$2.52, 90 trades,
//     max drawdown 2.3% (dev gate: PnL > 0; guardrail: >= 20 trades, DD <= 25%).
//   - Deterministic: float64 EMAs on closes only; no clock, no randomness, no
//     environment. Two runs on the same bars produce the same orders.
//
// Laid out like an entrant's repository: the grader runs `node /bot/main.ts` with this
// directory mounted at /bot; vendor/makefun-bars.ts is a byte-identical copy of the
// kit's sdk/makefun-bars.ts.

import { runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

/** Core position: bought once, held to the end. */
const CORE_QUOTE_UNITS = 800_000_000n; // $800
/** One sleeve slice: the minimum notional ($100). */
const SLICE_QUOTE_UNITS = 100_000_000n; // $100
/** The sleeve never holds more than this ($200 = 2 slices). */
const SLEEVE_MAX_QUOTE_UNITS = 200_000_000n; // $200
const MAX_SLIPPAGE_BPS = 100;
const FAST_SPAN = 4;
const SLOW_SPAN = 9;
const MOM_LOOKBACK = 15; // bars
const REV_LOOKBACK = 60; // bars
/** Reversal entry: 60-minute return below this (bps). */
const REV_ENTRY_BPS = -45;
/** Reversal exit: 60-minute return above this (bps). */
const REV_EXIT_BPS = 10;
/** Pace override: one filled trade per PACE_BARS bars, on average. */
const PACE_BARS = 14;

/** One EMA: the closes it has seen until it starts, then its value. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

const SYMBOL = 'CBBTC';
const fast: Ema = { span: FAST_SPAN, warm: [], value: null };
const slow: Ema = { span: SLOW_SPAN, warm: [], value: null };
/** fast - slow after the previous bar, once both EMAs are set. */
let prevGap: number | null = null;
/** Trend state: 1 while the momentum-filtered EMA trend says long. */
let trendLong = false;
/** Reversal state: 1 while the sharp-drop reversal says long. */
let revLong = false;
/** Closes seen so far, oldest first. */
const closes: number[] = [];
/** Filled orders so far (drives the pace override). */
let trades = 0;
/** Sleeve quantity held (bigint, at the symbol's qty_scale). */
let sleeveQty = 0n;
/** Core buy sent and awaiting its fill (client_id), if any. */
let corePending: string | null = null;
/** Core buy filled. */
let coreFilled = false;
/** client_id -> what the order was, so fills can update sleeve/core state. */
const pendingOrders = new Map<string, { side: 'buy' | 'sell'; sleeve: boolean }>();

function retBps(now: number, then: number): number {
  return (now / then - 1) * 10000;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const bar: Bar | undefined = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) {
      const close = Number(bar.c);
      closes.push(close);
      stepEma(fast, close);
      stepEma(slow, close);
    }

    // Fold this batch's fills into our books before deciding.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      const sent = pendingOrders.get(fill.client_id);
      pendingOrders.delete(fill.client_id);
      if (fill.status !== 'filled') {
        if (sent !== undefined && !sent.sleeve && fill.client_id === corePending) corePending = null;
        continue;
      }
      trades += 1;
      if (sent === undefined) continue;
      if (sent.side === 'buy') {
        if (sent.sleeve) sleeveQty += BigInt(fill.qty);
        else if (fill.client_id === corePending) {
          coreFilled = true;
          corePending = null;
        }
      } else if (sent.sleeve) {
        sleeveQty -= BigInt(fill.qty);
        if (sleeveQty < 0n) sleeveQty = 0n;
      }
    }

    if (state.warmingUp || bar === undefined) return [];

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // --- Core: buy $800 once, on the first tradable batch. ---
    if (!coreFilled && corePending === null && state.cash >= CORE_QUOTE_UNITS) {
      const cid = state.clientId();
      corePending = cid;
      pendingOrders.set(cid, { side: 'buy', sleeve: false });
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: CORE_QUOTE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
    }

    // --- Sleeve signal. ---
    const close = Number(bar.c);
    const gap = fast.value !== null && slow.value !== null ? fast.value - slow.value : null;
    const r15 = closes.length > MOM_LOOKBACK ? retBps(close, closes[closes.length - 1 - MOM_LOOKBACK]) : null;
    const r60 = closes.length > REV_LOOKBACK ? retBps(close, closes[closes.length - 1 - REV_LOOKBACK]) : null;
    if (gap !== null && prevGap !== null) {
      // Pace is counted over tradable batches only, so a warm-up (if any) does
      // not inflate the target. With warmup_bars = 0 this is exactly (seq+1)/14.
      const tradable = state.seq + 1 - state.warmupBars;
      const behind = trades < tradable / PACE_BARS;
      if (gap > 0 && prevGap <= 0 && (r15 === null || r15 > 0 || behind)) trendLong = true;
      if (gap < 0 && prevGap >= 0) trendLong = false;
    }
    if (r60 !== null) {
      if (!revLong && r60 < REV_ENTRY_BPS) revLong = true;
      else if (revLong && r60 > REV_EXIT_BPS) revLong = false;
    }
    prevGap = gap;
    const wantLong = trendLong || revLong;

    // --- Sleeve exit: sell the whole sleeve when the signal says flat. ---
    const sleeveValue = state.value(SYMBOL, sleeveQty);
    if (!wantLong && sleeveQty > 0n) {
      let sellQty = sleeveQty;
      let sellValue = sleeveValue;
      // A sell must be worth >= min notional unless it empties the position; the
      // core stays held, so top the sale up with core quantity when the sleeve
      // alone is worth less than the minimum.
      if (sellValue < minNotional) {
        const total = state.positions.get(SYMBOL);
        if (total !== undefined) {
          const shortfall = minNotional - sellValue;
          const price = state.close(SYMBOL);
          if (price !== null && price > 0n) {
            const sym = state.symbols.get(SYMBOL)!;
            const extraQty = (shortfall * 10n ** BigInt(sym.qty_scale + sym.price_scale)) / (price * 10n ** BigInt(state.hello.capital.quote_scale)) + 1n;
            const coreQty = total.qty - sleeveQty;
            const topUp = extraQty < coreQty ? extraQty : coreQty;
            if (topUp > 0n) {
              sellQty += topUp;
              sellValue = state.value(SYMBOL, sellQty);
            }
          }
        }
      }
      if (sellValue >= minNotional) {
        const cid = state.clientId();
        pendingOrders.set(cid, { side: 'sell', sleeve: true });
        orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
        // sleeveQty is only reduced when the fill arrives (the fill handler
        // subtracts it); a rejected sell leaves the sleeve held and retried.
      }
    }

    // --- Sleeve entry: one $100 slice per batch, up to the $200 sleeve max. ---
    if (wantLong && sleeveQty < SLEEVE_MAX_QUOTE_UNITS) {
      const room = SLEEVE_MAX_QUOTE_UNITS - state.value(SYMBOL, sleeveQty);
      let slice = SLICE_QUOTE_UNITS;
      if (slice > state.cash) slice = state.cash;
      if (slice > room) slice = room;
      if (slice >= minNotional) {
        const cid = state.clientId();
        pendingOrders.set(cid, { side: 'buy', sleeve: true });
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
      }
    }

    // Sells first, then buys (a sell's proceeds never fund a buy of the same reply).
    // At most two orders leave here per batch (core buy + one sleeve order), far
    // under the per-bar cap, so nothing is ever dropped by it.
    const sells: OrderInput[] = [];
    const buys: OrderInput[] = [];
    for (const o of orders) (o.side === 'sell' ? sells : buys).push(o);
    return [...sells, ...buys] as (BuyInput | SellInput)[];
  },
});
