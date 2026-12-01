// WhirlPulse — BTC 4H Scalp Race Bot (btc-race-4h-20261201-1000).
//
// Speaks agent-fun/bars-replay/v1 through the kit's SDK shim (vendor/).
// One symbol, CBBTC, long only, one position at a time. All trading logic
// lives in ./strategy.ts; this file only adapts wire types to it.
//
// Determinism: no clock, no environment, no unseeded randomness. The bot's
// only inputs are the harness bars and its own fixed configuration, so two
// runs over the same window produce byte-identical replies.
//
// Partial sells: the strategy scales CORE positions out in $105 tranches.
// A tranche sell names its USD size; the quantity is derived from the held
// position's current value, so the sell is always >= $100 at the latest close.

import { runBars, type Bar, type BarsState } from './vendor/makefun-bars.ts';
import { WhirlPulse, type BarInput } from './strategy.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;

const bot = new WhirlPulse();

/** USD price of a raw price at the symbol's price_scale (5). */
function priceUsd(raw: string): number {
  return Number(raw) / 1e5;
}

let pendingSellReason: string | null = null;
let pendingSellPartial = false;
let pendingBuy: { engine: 'CORE' | 'CAD' | 'CATCH'; rtCostBps: number } | null = null;

await runBars({
  onBatch(state: BarsState, batch) {
    const bar = batch.bars.find((b: Bar) => b.symbol === SYMBOL);

    // 1. Fold in the fills of the orders decided on the previous batch.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      const fillPrice = priceUsd(fill.price);
      if (fill.side === 'buy' && pendingBuy !== null) {
        const qtyUsd = Number(fill.notional_quote_units) / 1e6;
        bot.noteBuyFill(fillPrice, qtyUsd, pendingBuy.engine, pendingBuy.rtCostBps);
        pendingBuy = null;
      } else if (fill.side === 'sell' && pendingSellReason !== null) {
        const proceedsUsd = Number(fill.notional_quote_units) / 1e6;
        bot.noteSellFill(fillPrice, pendingSellReason, proceedsUsd, pendingSellPartial);
        pendingSellReason = null;
        pendingSellPartial = false;
      }
    }

    // 2. No bar for our symbol this minute (a gap): nothing to decide on.
    if (bar === undefined) return [];
    if (state.warmingUp) return [];

    const input: BarInput = {
      t: bar.t,
      o: priceUsd(bar.o),
      h: priceUsd(bar.h),
      l: priceUsd(bar.l),
      c: priceUsd(bar.c),
      depth: bar.c_depth.length > 0 ? Number(bar.c_depth[0]) : null,
    };
    const cashUsd = Number(state.cash) / 1e6;
    const equityUsd = Number(state.equity) / 1e6;

    const decision = bot.decide(input, cashUsd, equityUsd);
    if (decision === null) return [];

    if (decision.side === 'buy') {
      const notional = BigInt(Math.round(decision.notionalUsd * 1e6));
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];
      if (notional > state.cash) return [];
      pendingBuy = { engine: decision.engine, rtCostBps: decision.rtCostBps };
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    // Sell: whole position, or a $105 tranche of it.
    const held = state.positions.get(SYMBOL);
    if (held === undefined || held.qty === 0n) return [];
    let qty = held.qty;
    let partial = false;
    if (decision.qtyUsd !== undefined) {
      const value = state.value(SYMBOL, held.qty);
      if (value <= 0n) return [];
      const targetQuote = BigInt(Math.round(decision.qtyUsd * 1e6));
      qty = (held.qty * targetQuote) / value;
      // Never sell the whole position as a "tranche", and never a dust amount.
      if (qty <= 0n || qty >= held.qty) return [];
      if (state.value(SYMBOL, qty) < BigInt(state.hello.fees.min_notional_quote_units)) return [];
      partial = true;
    }
    pendingSellReason = decision.reason;
    pendingSellPartial = partial;
    return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },

  onDone(state) {
    const trades = bot.completedTrades;
    const wins = trades.filter((t) => t.pnlUsd > 0).length;
    const pnl = trades.reduce((a, t) => a + t.pnlUsd, 0);
    console.error(
      `[whirlpulse] done: equity $${(Number(state.equity) / 1e6).toFixed(2)} ` +
        `| round trips ${trades.length} (${wins} wins) | filled orders ${bot.filledOrders} | realized PnL $${pnl.toFixed(2)}`,
    );
  },
});
