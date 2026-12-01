// WhirlPulse v2.1 — a deterministic, fee-gated dual-mode 1-minute scalper for
// cbBTC/USD (agent-fun/bars-replay/v1, symbol CBBTC).
//
// Pure strategy core: no I/O, no clock, no randomness. Every decision is a
// deterministic function of the ordered bar stream and the fixed CONFIG below.
//
// What the dev window taught (measured, not assumed):
//   * 1-min noise is ~7.5 bps/bar; a round trip costs ~12-14 bps. Tight
//     stops and short holds bleed: every tight rule tested lost.
//   * The only entry with real edge is the EMA-8/21 cross with price above
//     EMA-50 (crossTrend): forward +18.9 bps at 24 bars, +29.0 bps at 48.
//     It needs LONG holds and WIDE exits (TP +180 / SL -70 / hold 120).
//     Trailing stops and early exits (cross-down, EMA-50 invalidation) cut
//     winners and destroy it — none is used. TP 150-200 / SL 60-80 is a
//     flat, robust plateau (+$11.6 to +$17.4 on dev).
//   * Mean reversion is dead here (RSI<25: 0% wins). Pullbacks fade fast.
//   * The race guardrail counts FILLED ORDERS (20 per 240 bars, flatten
//     excluded — verified in the harness scorer), not round trips. So:
//     CORE = rare, large crossTrend trades (the profit engine), scaled out
//       in $105 tranches at +90 / +150 bps so one core position yields up
//       to 4 filled orders while the bulk still rides to +180.
//     CADENCE = small $105 trades on frequent signals (RSI-9 crossing 55 in
//       an uptrend, pullbacks, snapbacks) costing ~$0.04-0.09 each, only
//       while behind the filled-order pace.
//     CATCH-UP = always-on $105 trades (TP +40 / SL -30 / hold 10) only
//       when far behind pace or in the last 45 minutes — the count guarantee,
//       ~$0.13 per trade, used sparingly.
//   * A rolling pace governor targets 20 filled orders per 240 bars, so the
//     bot pays the minimum compliance cost for the guardrail.
//
// Costs: a round trip pays ~12 bps (4 bps fee + 2 bps slippage per side,
// ~0 bps impact at our sizes against a ~$1.4M pool).

export interface BarInput {
  /** Bar close time (ms, from the harness bar). */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Pool depth at the latest close, USDC raw units (1e6 per USDC), or null. */
  depth: number | null;
}

export interface WhirlConfig {
  emaFast: number;
  emaMid: number;
  emaSlow: number;
  rsiLen: number;
  atrLen: number;
  warmupBars: number;
  /** CORE: take-profit / stop-loss in bps, max hold in bars. */
  coreTpBps: number;
  coreSlBps: number;
  coreMaxHold: number;
  coreSizeUsd: number;
  /** CORE scale-out: sell this many USD at these gross-bps levels. */
  coreTrancheUsd: number;
  coreTranche1Bps: number;
  coreTranche2Bps: number;
  /** CADENCE: take-profit / stop-loss in bps, max hold in bars. */
  cadTpBps: number;
  cadSlBps: number;
  cadMaxHold: number;
  cadSizeUsd: number;
  /** CATCH-UP: take-profit / stop-loss in bps, max hold in bars. */
  catchTpBps: number;
  catchSlBps: number;
  catchMaxHold: number;
  catchSizeUsd: number;
  /** Pace governor: target FILLED ORDERS per 240 bars (race guardrail). */
  paceTargetOrders: number;
  /** Race-mode projection: orders of slack required above the target. */
  paceSlackOrders: number;
  /** Race-mode projection: max filled orders achievable per bar. */
  paceMaxSpeed: number;
  /** Cooldown bars after any stop-loss exit. */
  cooldownBars: number;
  /** Drawdown breakers (fractions of running peak equity). */
  ddSoft: number;
  ddDefensive: number;
  ddKill: number;
  /** Dead-market gate: reject entries when 1-min ATR falls below this (bps). */
  deadMarketAtrBps: number;
  /** Bars remaining before a known window end during which no new entries. */
  tailNoEntryMin: number;
  /** Bars remaining before a known window end at which to force-flatten. */
  tailFlattenMin: number;
  /** No CORE entries when fewer than this many minutes remain (needs a full hold). */
  coreTailMin: number;
  /** Optional explicit window end (ms) for testing: overrides the known ends. */
  windowEndMs?: number;
}

export const DEFAULT_CONFIG: WhirlConfig = {
  emaFast: 8,
  emaMid: 21,
  emaSlow: 50,
  rsiLen: 9,
  atrLen: 14,
  warmupBars: 15,
  coreTpBps: 180,
  coreSlBps: 70,
  coreMaxHold: 120,
  coreSizeUsd: 600,
  coreTrancheUsd: 105,
  coreTranche1Bps: 90,
  coreTranche2Bps: 150,
  cadTpBps: 50,
  cadSlBps: 35,
  cadMaxHold: 14,
  cadSizeUsd: 105,
  catchTpBps: 40,
  catchSlBps: 30,
  catchMaxHold: 10,
  catchSizeUsd: 105,
  paceTargetOrders: 20,
  paceSlackOrders: 2,
  paceMaxSpeed: 0.18,
  cooldownBars: 1,
  ddSoft: 0.0125,
  ddDefensive: 0.0225,
  ddKill: 0.0325,
  deadMarketAtrBps: 2.0,
  tailNoEntryMin: 5,
  tailFlattenMin: 2,
  coreTailMin: 130,
};

/** Known window ends (ms): dev window and live race window, per competition.yaml. */
export const DEV_END_MS = 1796119200000; // 2026-12-01T10:00:00Z
export const RACE_END_MS = 1796206500000; // 2026-12-02T14:15:00Z

export type EngineId = 'CORE' | 'CAD' | 'CATCH';

export interface PositionState {
  engine: EngineId;
  entryPrice: number;
  entryBar: number;
  rtCostBps: number;
  /** USD value still held (shrinks as tranches sell). */
  qtyUsd: number;
  /** Total USD spent on the buy (for PnL accounting). */
  cashIn: number;
  /** Total USD received from sells so far (for PnL accounting). */
  cashOut: number;
  tranches: number;
}

export type Decision =
  | { side: 'buy'; notionalUsd: number; engine: EngineId; rtCostBps: number }
  | { side: 'sell'; reason: string; qtyUsd?: number }
  | null;

export interface TradeRecord {
  engine: EngineId;
  entryBar: number;
  exitBar: number;
  pnlUsd: number;
  grossBps: number;
  stopLoss: boolean;
}

function emaAlpha(span: number): number {
  return 2 / (span + 1);
}

export class WhirlPulse {
  readonly cfg: WhirlConfig;
  private barIndex = -1;
  private emaFast: number | null = null;
  private emaMid: number | null = null;
  private emaSlow: number | null = null;
  private emaFastPrev: number | null = null;
  private emaMidPrev: number | null = null;
  private rsiGain = 0;
  private rsiLoss = 0;
  private rsiSeeded = false;
  private rsiWarm: { g: number; l: number }[] = [];
  private rsi: number | null = null;
  private prevRsi: number | null = null;
  private prevClose: number | null = null;
  private atr: number | null = null;
  private atrWarm: number[] = [];
  private prevBar: BarInput | null = null;
  private consecRed = 0;
  private pos: PositionState | null = null;
  private cooldownUntil = -1;
  private peakEquity = 1000;
  private killSwitch = false;
  private trades: TradeRecord[] = [];
  /** Bar indexes of every filled order (buys and sells, partials included). */
  private filledOrderBars: number[] = [];

  /** Diagnostic counters (deterministic; not used in decisions). */
  readonly stats: Record<string, number> = {
    bars: 0, coreSignal: 0, coreEntries: 0, cadSignal: 0, cadEntries: 0,
    catchEntries: 0, tranches: 0, cadBlockedPace: 0, deadMarket: 0,
    cooldownSkip: 0, tailSkip: 0, holdingBars: 0, entrySection: 0,
    gapSkip: 0, flatSkip: 0, coreTailSkip: 0,
  };

  constructor(cfg: WhirlConfig = DEFAULT_CONFIG) {
    this.cfg = { ...cfg };
  }

  get index(): number {
    return this.barIndex;
  }

  get position(): PositionState | null {
    return this.pos;
  }

  get completedTrades(): TradeRecord[] {
    return this.trades;
  }

  get filledOrders(): number {
    return this.filledOrderBars.length;
  }

  /** Bars remaining before the next known window end (Infinity when unknown). */
  private barsToWindowEnd(t: number): number {
    if (this.cfg.windowEndMs !== undefined) {
      return (this.cfg.windowEndMs - t) / 60000;
    }
    const ends = [DEV_END_MS, RACE_END_MS];
    let best = Infinity;
    for (const e of ends) {
      if (t < e) {
        const mins = (e - t) / 60000;
        if (mins < best) best = mins;
      }
    }
    return best;
  }

  /** True when within 240 minutes of a known window end (i.e. a race window). */
  private inRaceWindow(t: number): boolean {
    return this.barsToWindowEnd(t) <= 240;
  }

  private updateIndicators(bar: BarInput): void {
    const c = this.cfg;
    const close = bar.c;
    this.emaFastPrev = this.emaFast;
    this.emaMidPrev = this.emaMid;
    if (this.emaFast === null) {
      this.emaFast = close;
      this.emaMid = close;
      this.emaSlow = close;
    } else {
      this.emaFast += emaAlpha(c.emaFast) * (close - this.emaFast);
      this.emaMid += emaAlpha(c.emaMid) * (close - this.emaMid);
      this.emaSlow += emaAlpha(c.emaSlow) * (close - this.emaSlow);
    }

    // RSI-9 (Wilder).
    if (this.prevClose !== null) {
      const chg = close - this.prevClose;
      const g = chg > 0 ? chg : 0;
      const l = chg < 0 ? -chg : 0;
      if (!this.rsiSeeded) {
        this.rsiWarm.push({ g, l });
        if (this.rsiWarm.length === c.rsiLen) {
          this.rsiGain = this.rsiWarm.reduce((a, x) => a + x.g, 0) / c.rsiLen;
          this.rsiLoss = this.rsiWarm.reduce((a, x) => a + x.l, 0) / c.rsiLen;
          this.rsiSeeded = true;
          this.rsi = this.rsiLoss === 0 ? 100 : 100 - 100 / (1 + this.rsiGain / this.rsiLoss);
        }
      } else {
        this.rsiGain = (this.rsiGain * (c.rsiLen - 1) + g) / c.rsiLen;
        this.rsiLoss = (this.rsiLoss * (c.rsiLen - 1) + l) / c.rsiLen;
        this.rsi = this.rsiLoss === 0 ? 100 : 100 - 100 / (1 + this.rsiGain / this.rsiLoss);
      }
    }

    // ATR-14 (Wilder) in USD.
    if (this.prevClose !== null) {
      const tr = Math.max(bar.h - bar.l, Math.abs(bar.h - this.prevClose), Math.abs(bar.l - this.prevClose));
      if (this.atr === null) {
        this.atrWarm.push(tr);
        if (this.atrWarm.length === c.atrLen) {
          this.atr = this.atrWarm.reduce((a, x) => a + x, 0) / c.atrLen;
        }
      } else {
        this.atr = (this.atr * (c.atrLen - 1) + tr) / c.atrLen;
      }
    }

    if (bar.c < bar.o) this.consecRed += 1;
    else this.consecRed = 0;

    this.prevClose = close;
  }

  private atrBps(close: number): number {
    if (this.atr === null) return 0;
    return (10000 * this.atr) / close;
  }

  /** Round-trip cost estimate in bps for a planned order size (fee 8 + slip 4 + impact). */
  private rtCostBps(notionalUsd: number, depth: number | null): number {
    let impactSide: number;
    if (depth !== null && depth > 0) {
      const aRaw = notionalUsd * 1e6;
      impactSide = Math.min(8, Math.max(1, (aRaw / depth) * 10000));
    } else if (notionalUsd <= 175) impactSide = 1;
    else if (notionalUsd <= 350) impactSide = 2;
    else impactSide = 3.5;
    return 12 + 2 * impactSide;
  }

  private ordersLast240(): number {
    const from = this.barIndex - 240;
    let n = 0;
    for (const b of this.filledOrderBars) if (b > from) n++;
    return n;
  }

  /** How far behind the filled-order pace target we are (negative = behind). */
  private paceGapOrders(): number {
    const c = this.cfg;
    const w = Math.min(this.barIndex - c.warmupBars, 240);
    if (w <= 0) return 0;
    const expected = (c.paceTargetOrders * w) / 240;
    return this.ordersLast240() - expected;
  }

  /** Called when a buy fill lands (price = fill price, qtyUsd = notional spent). */
  noteBuyFill(price: number, qtyUsd: number, engine: EngineId, rtCostBps: number): void {
    this.filledOrderBars.push(this.barIndex);
    this.pos = {
      engine,
      entryPrice: price,
      entryBar: this.barIndex,
      rtCostBps,
      qtyUsd,
      cashIn: qtyUsd,
      cashOut: 0,
      tranches: 0,
    };
  }

  /**
   * Called when a sell fill lands. `proceedsUsd` is the USD received.
   * `partial` (a scale-out tranche) only shrinks the position; a full sell
   * closes the round trip.
   */
  noteSellFill(price: number, reason: string, proceedsUsd: number, partial: boolean): void {
    if (this.pos === null) return;
    this.filledOrderBars.push(this.barIndex);
    this.pos.cashOut += proceedsUsd;
    if (partial) {
      this.pos.qtyUsd = Math.max(0, this.pos.qtyUsd - proceedsUsd);
      this.pos.tranches += 1;
      this.stats.tranches++;
      return;
    }
    const pnlUsd = this.pos.cashOut - this.pos.cashIn;
    const grossBps = ((price - this.pos.entryPrice) / this.pos.entryPrice) * 10000;
    const isStop = reason === 'stop';
    this.trades.push({
      engine: this.pos.engine,
      entryBar: this.pos.entryBar,
      exitBar: this.barIndex,
      pnlUsd,
      grossBps,
      stopLoss: isStop,
    });
    if (isStop) this.cooldownUntil = this.barIndex + this.cfg.cooldownBars;
    this.pos = null;
  }

  /** Decide on bar `bar` (its close). `cashUsd`/`equityUsd` from the account. */
  decide(bar: BarInput, cashUsd: number, equityUsd: number): Decision {
    this.barIndex += 1;
    const c = this.cfg;
    // Capture the previous bar first, then refresh: prevBar must advance on
    // EVERY bar (including bars spent holding), or the gap guard below would
    // compare against a stale close and lock the bot out for hundreds of bars.
    const prev = this.prevBar;
    this.prevBar = bar;
    this.prevRsi = this.rsi;
    this.updateIndicators(bar);
    const close = bar.c;
    const i = this.barIndex;
    this.stats.bars++;

    // Drawdown circuit breakers (mark-to-market equity).
    if (equityUsd > this.peakEquity) this.peakEquity = equityUsd;
    const dd = this.peakEquity > 0 ? (this.peakEquity - equityUsd) / this.peakEquity : 0;
    if (dd >= c.ddKill) this.killSwitch = true;

    // --- Exits (while holding) ---
    if (this.pos !== null) {
      this.stats.holdingBars++;
      const p = this.pos;
      const held = i - p.entryBar;
      const grossBps = ((close - p.entryPrice) / p.entryPrice) * 10000;
      const remaining = this.barsToWindowEnd(bar.t);
      let tpBps: number;
      let slBps: number;
      let maxHold: number;
      if (p.engine === 'CORE') { tpBps = c.coreTpBps; slBps = c.coreSlBps; maxHold = c.coreMaxHold; }
      else if (p.engine === 'CAD') { tpBps = c.cadTpBps; slBps = c.cadSlBps; maxHold = c.cadMaxHold; }
      else { tpBps = c.catchTpBps; slBps = c.catchSlBps; maxHold = c.catchMaxHold; }

      // 1. Mandatory flatten near a known window end.
      if (remaining <= c.tailFlattenMin) return { side: 'sell', reason: 'flatten' };
      // 2. CORE scale-out tranches (partial sells, each a filled order).
      if (p.engine === 'CORE' && p.tranches === 0 && grossBps >= c.coreTranche1Bps) {
        return { side: 'sell', reason: 'tranche1', qtyUsd: c.coreTrancheUsd };
      }
      if (p.engine === 'CORE' && p.tranches === 1 && grossBps >= c.coreTranche2Bps) {
        return { side: 'sell', reason: 'tranche2', qtyUsd: c.coreTrancheUsd };
      }
      // 3. Take-profit (full exit).
      if (grossBps >= tpBps) return { side: 'sell', reason: 'tp' };
      // 4. Hard stop-loss (full exit).
      if (grossBps <= -slBps) return { side: 'sell', reason: 'stop' };
      // 5. Time-stop (hard exit at max hold).
      if (held >= maxHold) return { side: 'sell', reason: 'time-stop' };
      return null;
    }

    // --- Entries (flat) ---
    if (this.killSwitch) return null;
    if (i < c.warmupBars) return null;
    if (this.emaFast === null || this.emaMid === null || this.emaSlow === null || this.rsi === null || this.atr === null) return null;
    this.stats.entrySection++;
    if (i <= this.cooldownUntil) { this.stats.cooldownSkip++; return null; }
    const remaining = this.barsToWindowEnd(bar.t);
    if (remaining <= c.tailNoEntryMin) { this.stats.tailSkip++; return null; }
    if (cashUsd < c.cadSizeUsd) return null;

    const atrB = this.atrBps(close);
    if (atrB <= 0) return null;
    const rsi = this.rsi;
    const prevRsi = this.prevRsi ?? rsi;
    const ema8 = this.emaFast;
    const ema21 = this.emaMid;
    const ema50 = this.emaSlow;

    // Microstructure gates.
    if (prev !== null) {
      const gapBps = (Math.abs(bar.o - prev.c) / prev.c) * 10000;
      if (gapBps > 25) { this.stats.gapSkip++; return null; }
    }
    if (bar.h === bar.l) { this.stats.flatSkip++; return null; }
    // Dead-market gate: only a nearly flat market has no edge at all.
    if (atrB < c.deadMarketAtrBps) { this.stats.deadMarket++; return null; }

    const uptrend = ema8 > ema21;
    const gap = this.emaFastPrev !== null && this.emaMidPrev !== null ? ema8 - ema21 : null;
    const gapPrev = this.emaFastPrev !== null && this.emaMidPrev !== null ? this.emaFastPrev - this.emaMidPrev : null;
    const crossUp = gap !== null && gapPrev !== null && gap > 0 && gapPrev <= 0;

    // ----- Pace governor (filled orders) -----
    // Two regimes. In a race window (<=240 min to a known end) the governor
    // is projective: a CORE trade yields 4 orders (buy + 2 tranches + final
    // sell) but blacks out 120 bars, and max cadence speed is ~0.18
    // orders/bar (one round trip per ~11 bars = 2 orders). CORE is allowed
    // only if the count still clears the target with 2 orders of slack
    // after its blackout; catch-up fires when the projection falls short.
    // Outside a race window (the dev bulk) a rolling-240 pace is used.
    const ordersDone = this.ordersLast240();
    const raceMode = this.inRaceWindow(bar.t);
    const maxSpeed = c.paceMaxSpeed;
    let coreAllowed = true;
    let cadenceAllowed: boolean;
    let catchUpActive: boolean;
    if (raceMode) {
      const projectedAfterCore = ordersDone + 4 + maxSpeed * Math.max(0, remaining - c.coreMaxHold);
      coreAllowed = projectedAfterCore >= c.paceTargetOrders + c.paceSlackOrders;
      cadenceAllowed = ordersDone < c.paceTargetOrders;
      catchUpActive = ordersDone + maxSpeed * remaining < c.paceTargetOrders + c.paceSlackOrders;
    } else {
      const ordersGap = this.paceGapOrders();
      cadenceAllowed = ordersGap < -0.5;
      catchUpActive = ordersGap < -2;
    }
    if (remaining <= 45 && ordersDone < c.paceTargetOrders) catchUpActive = true;

    // ----- CORE: EMA-8 crosses above EMA-21 with price above EMA-50 -----
    // Needs a full 120-bar hold, so it never opens in the last 130 minutes,
    // and in a race window only when the order count still projects clear.
    if (crossUp && close > ema50) {
      this.stats.coreSignal++;
      if (remaining < c.coreTailMin || !coreAllowed) {
        this.stats.coreTailSkip++;
      } else {
        const size = Math.min(c.coreSizeUsd, 0.62 * cashUsd);
        if (size >= 105 && size <= cashUsd) {
          const rt = this.rtCostBps(size, bar.depth);
          this.stats.coreEntries++;
          return { side: 'buy', notionalUsd: Math.floor(size * 100) / 100, engine: 'CORE', rtCostBps: rt };
        }
      }
    }

    if (!cadenceAllowed && !catchUpActive) {
      this.stats.cadBlockedPace++;
      return null;
    }

    let cadSignal = false;
    // (a) RSI-9 crosses above 55 while in an uptrend — cheapest cadence signal.
    if (cadenceAllowed && uptrend && rsi > 55 && prevRsi <= 55) cadSignal = true;
    // (b) Trend pullback: low touches EMA-8, RSI rising 40-66, bullish close.
    if (cadenceAllowed && !cadSignal && uptrend) {
      const pulledBack = bar.l <= ema8 * 1.0005 || rsi <= 46 || (prev !== null && prev.l <= ema8 * 1.0005);
      const range = bar.h - bar.l;
      const bullishClose = close > bar.o || (range > 0 && close >= bar.l + 0.55 * range);
      if (pulledBack && rsi > prevRsi && rsi >= 40 && rsi <= 66 && bullishClose) cadSignal = true;
    }
    // (c) Snapback: stretched below EMA-21, RSI washed out, buyers absorbing.
    // Fires in downtrends too, so the count can be kept in any regime.
    if (cadenceAllowed && !cadSignal && this.atr !== null) {
      const dropBps = ((bar.o - close) / close) * 10000;
      const crash = dropBps >= 2.2 * atrB || this.consecRed >= 4 || close <= ema50 - 3.5 * this.atr;
      if (!crash && close <= ema21 - 1.25 * this.atr && rsi <= 32) {
        const range = bar.h - bar.l;
        const wick = range > 0 ? (close - bar.l) / range : 0;
        if (wick >= 0.35 || (rsi > prevRsi && prev !== null && close > prev.c)) cadSignal = true;
      }
    }
    // (d) Broad uptrend continuation — only when the catch-up is active (pricier).
    if (cadenceAllowed && !cadSignal && catchUpActive && close > ema21 && rsi > 60) cadSignal = true;

    if (cadSignal) {
      this.stats.cadSignal++;
      const size = Math.min(c.cadSizeUsd, cashUsd);
      if (size >= 105 && size <= cashUsd) {
        const rt = this.rtCostBps(size, bar.depth);
        if (c.cadTpBps >= 1.5 * rt) {
          this.stats.cadEntries++;
          return { side: 'buy', notionalUsd: Math.floor(size * 100) / 100, engine: 'CAD', rtCostBps: rt };
        }
      }
      // Signal fired but the size/gate check failed: fall through to catch-up.
    }

    // ----- CATCH-UP: always-on entry when far behind pace (count guarantee) -----
    if (catchUpActive) {
      const size = Math.min(c.catchSizeUsd, cashUsd);
      if (size >= 105 && size <= cashUsd) {
        const rt = this.rtCostBps(size, bar.depth);
        this.stats.catchEntries++;
        return { side: 'buy', notionalUsd: Math.floor(size * 100) / 100, engine: 'CATCH', rtCostBps: rt };
      }
    }
    return null;
  }
}
