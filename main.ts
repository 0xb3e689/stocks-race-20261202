// Meridian xStocks Bot for make.fun's 24h live tokenized stocks race
// (agent-fun/bars-replay/v1).
//
// Design principles (100% deterministic, causal, offline, zero wall-clock):
// 1. Asset Role Separation:
//    - Alpha Leaders (NVDAX, TSLAX): high-beta single stocks capable of 3-8%
//      intraday swings that clear the ~35-42 bps Raydium CLMM round-trip cost.
//    - Regime Compass & Guardrail Reserve (QQQX, SPYX): filter out red/choppy
//      sessions and serve as low-impact $1.25 probe venues if < 20 fills occur.
// 2. Two-Path Causal Entry Engine (UTC 09:20-19:20 active session):
//    - Path 1 (Momentum Ignition): broad index thrust + fresh 60m/120m breakout
//      with efficiency-ratio confirmation and anti-blowoff extension cap.
//    - Path 2 (Persistent Smooth Grind-Up): multi-hour steady uptrend with
//      high directional efficiency (ER60 >= 0.40, ER120 >= 0.40) and aligned EMAs.
// 3. Volatility-Adaptive Risk & Profit Protection:
//    - Hard stop and trailing distance adapt to EWMA 60m volatility, ratchet
//      tighter above +280 bps peak, include a big-winner floor above +220 bps,
//      and tighten in late overnight hours after US after-hours close.
// 4. 3-Bar TWAP & Exact Cap Hygiene:
//    - Splits buys/sells across 3 bars to cut constant-product AMM impact by ~67%,
//      respects BigInt weightRoom/cash/min_notional/missing-bar boundaries, and
//      smoothly unwinds open positions across bars 1435..1438.

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bars.ts';

const ALPHA_LEADERS = ['NVDAX', 'TSLAX'] as const;
const ALL_UNIVERSE = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;

const CFG = {
  // Timing boundaries (minutes relative to scored window & UTC clock)
  minEntryBar: 125,
  lastEntryBar: 1160,
  minUtcMin: 560, // 09:20 UTC
  maxUtcMin: 1160, // 19:20 UTC
  guardrailStartBar: 1350,
  guardrailLastBuyBar: 1433,
  lateUnwindStartBar: 1435,
  windowEndBar: 1439,
  lateSessionBar: 1200,

  // Cross-asset index regime thresholds (bps)
  thrustQ60: 20,
  thrustQ120: 15,
  thrustQ30: 5,
  thrustQOpen: 0,
  thrustSOpen: -15,

  grindQ120: 20,
  grindQ60: 8,
  grindQ30: 3,
  grindQOpen: 15,
  grindSOpen: 5,

  minBreadth: 3,

  // Path 1: Momentum Ignition thresholds (bps / ratio)
  p1MinR60: 55,
  p1MaxR60: 220,
  p1MinR120: 45,
  p1MaxR120: 240,
  p1MinExt60: 5,
  p1MaxExt60: 130,
  p1MinR20: 8,
  p1MinNearHi: -25,
  p1MaxDdFromDayHi: 40,
  p1MinER60: 0.25,
  p1MinFromOpen: 15,

  // Path 2: Persistent Smooth Grind thresholds (bps / ratio)
  p2MinBars: 185,
  p2MinR60: 32,
  p2MaxR60: 150,
  p2MinR120: 75,
  p2MaxR120: 240,
  p2MinR180: 100,
  p2MinExt60: 5,
  p2MaxExt60: 110,
  p2MinR20: 8,
  p2MinNearHi: -15,
  p2MaxDdFromDayHi: 25,
  p2MinER60: 0.40,
  p2MinER120: 0.40,
  p2MinFromOpen: 50,

  // Volatility-adaptive exits (bps)
  minVol60Bps: 35,
  minHardStopBps: 155,
  maxHardStopBps: 220,
  volStopMult: 2.0,
  trailArmBps: 145,
  minTrailBps: 155,
  maxTrailBps: 220,
  volTrailMult: 2.0,
  ratchetAtBps: 280,
  ratchetMult: 0.60,
  lateOvernightArmBps: 45,
  lateOvernightTrailBps: 55,
  bigFloorArmBps: 220,
  bigFloorExitBps: 40,

  // Position & risk caps
  maxSlots: 2,
  slotWeightBps: 4900n, // 49.0% per leader -> keeps ~2% cash buffer
  maxEntriesPerSymbol: 2,
  maxLossesPerSymbol: 1,
  maxTotalLosses: 2,
  lossCooldownBars: 90,
  winCooldownBars: 45,
  entrySlices: 3,
  exitSlices: 3,
  urgentExitSlices: 2,
  minRequiredTrades: 20,

  // Slippage bounds (bps)
  normalBuySlipBps: 180,
  normalSellSlipBps: 180,
  urgentSellSlipBps: 320,
  guardrailSlipBps: 250,
};

interface SymbolTracker {
  closes: number[];
  e20: number;
  e60: number;
  e180: number;
  ewVar: number;
  open0: number;
  dayHi: number;
  held: boolean;
  entryPx: number;
  peak: number;
  entryBar: number;
  fillQty: number;
  fillPxQty: number;
  buysLeft: number;
  sellsLeft: number;
  urgentExit: boolean;
  entries: number;
  losses: number;
  cooldown: number;
}

function createTracker(): SymbolTracker {
  return {
    closes: [],
    e20: 0,
    e60: 0,
    e180: 0,
    ewVar: 16,
    open0: 0,
    dayHi: 0,
    held: false,
    entryPx: 0,
    peak: 0,
    entryBar: -1,
    fillQty: 0,
    fillPxQty: 0,
    buysLeft: 0,
    sellsLeft: 0,
    urgentExit: false,
    entries: 0,
    losses: 0,
    cooldown: 0,
  };
}

function retBps(closes: readonly number[], lookback: number): number {
  const n = closes.length;
  if (n <= lookback) return 0;
  const base = closes[n - 1 - lookback]!;
  return base > 0 ? ((closes[n - 1]! - base) / base) * 10_000 : 0;
}

function efficiencyRatio(closes: readonly number[], lookback: number): number {
  const n = closes.length;
  if (n <= lookback) return 0;
  let path = 0;
  for (let k = n - lookback; k < n; k++) {
    const d = closes[k]! - closes[k - 1]!;
    path += d < 0 ? -d : d;
  }
  if (path <= 0) return 0;
  const net = closes[n - 1]! - closes[n - 1 - lookback]!;
  return (net < 0 ? -net : net) / path;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

class MeridianStockBot {
  readonly trackers = new Map<string, SymbolTracker>();
  scoredStartMs = 0;
  scoredStarted = false;
  filledTrades = 0;
  totalLosses = 0;
  guardrailSymbol: string | null = null;

  onHello(state: BarsState): void {
    this.trackers.clear();
    for (const sym of state.hello.symbols) {
      this.trackers.set(sym.symbol, createTracker());
    }
    for (const sym of ALL_UNIVERSE) {
      if (!this.trackers.has(sym)) {
        this.trackers.set(sym, createTracker());
      }
    }
    this.scoredStartMs = state.hello.first_close_ms + state.warmupBars * 60_000;
    this.scoredStarted = false;
  }

  private pushBar(bar: Bar): void {
    let tr = this.trackers.get(bar.symbol);
    if (tr === undefined) {
      tr = createTracker();
      this.trackers.set(bar.symbol, tr);
    }
    const close = Number(bar.c);
    const prev = tr.closes.length > 0 ? tr.closes[tr.closes.length - 1]! : close;
    if (tr.closes.length === 0) {
      tr.e20 = close;
      tr.e60 = close;
      tr.e180 = close;
      tr.open0 = close;
      tr.dayHi = close;
    } else {
      tr.e20 += (2 / 21) * (close - tr.e20);
      tr.e60 += (2 / 61) * (close - tr.e60);
      tr.e180 += (2 / 181) * (close - tr.e180);
      if (close > tr.dayHi) tr.dayHi = close;
      if (prev > 0) {
        const r1 = clamp(((close - prev) / prev) * 10_000, -80, 80);
        tr.ewVar = 0.97 * tr.ewVar + 0.03 * r1 * r1;
      }
    }
    tr.closes.push(close);
    if (tr.cooldown > 0) tr.cooldown--;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
        this.filledTrades++;
        if (fill.side === 'buy') {
          const tr = this.trackers.get(fill.symbol);
          if (tr !== undefined && tr.held) {
            const fq = Number(fill.qty);
            const fp = Number(fill.price);
            if (fq > 0 && fp > 0) {
              tr.fillQty += fq;
              tr.fillPxQty += fq * fp;
              tr.entryPx = tr.fillPxQty / tr.fillQty;
            }
          }
        }
      }
    }

    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      fresh.add(bar.symbol);
      this.pushBar(bar);
    }

    if (state.warmingUp) {
      return [];
    }

    if (!this.scoredStarted) {
      this.scoredStartMs = batch.t;
      this.scoredStarted = true;
    }
    const elapsedMin = Math.round((batch.t - this.scoredStartMs) / 60_000);
    if (elapsedMin >= CFG.windowEndBar) {
      return [];
    }

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const maxOpenPositions = state.hello.caps.max_open_positions;

    // 1. Late-window smooth TWAP unwind across bars 1435..1438
    if (elapsedMin >= CFG.lateUnwindStartBar) {
      const barsLeft = Math.max(1, CFG.windowEndBar - elapsedMin);
      const unwindOrders: OrderInput[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (unwindOrders.length >= maxOrders) break;
        if (!fresh.has(symbol)) continue;
        const heldQty = state.positions.get(symbol)?.qty ?? 0n;
        if (heldQty <= 0n) continue;
        const sliceQty = barsLeft <= 1 ? heldQty : heldQty / BigInt(barsLeft);
        const sellQty = this.resolveSellQty(state, symbol, heldQty, sliceQty, minNotional);
        if (sellQty > 0n) {
          const estVal = state.value(symbol, sellQty);
          const impact = Number(state.impactBps(symbol, estVal) ?? 10n);
          const slip = Math.max(CFG.urgentSellSlipBps, Math.min(450, impact + 220));
          unwindOrders.push({
            side: 'sell',
            symbol,
            qty: sellQty,
            max_slippage_bps: slip,
          });
        }
      }
      return unwindOrders;
    }

    const utcMs = ((batch.t % 86_400_000) + 86_400_000) % 86_400_000;
    const utcMin = Math.floor(utcMs / 60_000);
    const lateSession = elapsedMin >= CFG.lateSessionBar || utcMin < 255;

    // 2. Reconcile positions and evaluate exits
    for (const symbol of ALPHA_LEADERS) {
      const tr = this.trackers.get(symbol);
      if (tr === undefined || tr.closes.length === 0) continue;
      const close = tr.closes[tr.closes.length - 1]!;
      const heldQty = state.positions.get(symbol)?.qty ?? 0n;

      if (heldQty > 0n && tr.held) {
        if (tr.entryPx <= 0) {
          tr.entryPx = close;
          tr.peak = close;
          tr.entryBar = elapsedMin;
        }
        if (close > tr.peak) tr.peak = close;
        if (!fresh.has(symbol)) continue;

        const pnlBps = ((close - tr.entryPx) / tr.entryPx) * 10_000;
        const peakPnlBps = ((tr.peak - tr.entryPx) / tr.entryPx) * 10_000;
        const ddPeakBps = tr.peak > 0 ? ((tr.peak - close) / tr.peak) * 10_000 : 0;

        const vol60 = Math.max(CFG.minVol60Bps, Math.sqrt(tr.ewVar * 60));
        const hardStop = clamp(CFG.volStopMult * vol60, CFG.minHardStopBps, CFG.maxHardStopBps);
        let trailDist = clamp(CFG.volTrailMult * vol60, CFG.minTrailBps, CFG.maxTrailBps);
        if (peakPnlBps >= CFG.ratchetAtBps) trailDist *= CFG.ratchetMult;
        if (lateSession && peakPnlBps >= CFG.lateOvernightArmBps) {
          trailDist = Math.min(trailDist, CFG.lateOvernightTrailBps);
        }

        const hitHard = pnlBps <= -hardStop;
        const hitFloor = peakPnlBps >= CFG.bigFloorArmBps && pnlBps <= CFG.bigFloorExitBps;
        const hitTrail = peakPnlBps >= CFG.trailArmBps && ddPeakBps >= trailDist;

        if (hitHard || hitFloor || hitTrail) {
          if (pnlBps < 0) {
            tr.losses++;
            this.totalLosses++;
            tr.cooldown = CFG.lossCooldownBars;
          } else {
            tr.cooldown = CFG.winCooldownBars;
          }
          tr.held = false;
          tr.buysLeft = 0;
          tr.sellsLeft = hitHard ? CFG.urgentExitSlices : CFG.exitSlices;
          tr.urgentExit = hitHard;
        }
      } else if (heldQty === 0n && tr.buysLeft === 0) {
        tr.held = false;
        tr.entryPx = 0;
        tr.peak = 0;
        tr.fillQty = 0;
        tr.fillPxQty = 0;
      }
    }

    // 3. Evaluate cross-asset market regime and alpha leader entries
    if (
      elapsedMin >= CFG.minEntryBar &&
      elapsedMin <= CFG.lastEntryBar &&
      this.totalLosses < CFG.maxTotalLosses &&
      utcMin >= CFG.minUtcMin &&
      utcMin <= CFG.maxUtcMin
    ) {
      const qqq = this.trackers.get('QQQX');
      const spy = this.trackers.get('SPYX');
      if (qqq !== undefined && spy !== undefined && qqq.closes.length > 125 && spy.closes.length > 60) {
        const qC = qqq.closes[qqq.closes.length - 1]!;
        const sC = spy.closes[spy.closes.length - 1]!;
        const qRet30 = retBps(qqq.closes, 30);
        const qRet60 = retBps(qqq.closes, 60);
        const qRet120 = retBps(qqq.closes, 120);
        const qFromOpen = qqq.open0 > 0 ? ((qC - qqq.open0) / qqq.open0) * 10_000 : 0;
        const sFromOpen = spy.open0 > 0 ? ((sC - spy.open0) / spy.open0) * 10_000 : 0;

        let breadth = 0;
        for (const sym of ALL_UNIVERSE) {
          const tSym = this.trackers.get(sym);
          if (tSym !== undefined && tSym.closes.length > 0 && tSym.closes[tSym.closes.length - 1]! > tSym.e60) {
            breadth++;
          }
        }

        const marketThrustOK =
          qRet60 >= CFG.thrustQ60 &&
          qRet120 >= CFG.thrustQ120 &&
          qRet30 >= CFG.thrustQ30 &&
          qFromOpen >= CFG.thrustQOpen &&
          sFromOpen >= CFG.thrustSOpen &&
          breadth >= CFG.minBreadth;

        const marketGrindOK =
          qRet120 >= CFG.grindQ120 &&
          qRet60 >= CFG.grindQ60 &&
          qRet30 >= CFG.grindQ30 &&
          qFromOpen >= CFG.grindQOpen &&
          sFromOpen >= CFG.grindSOpen &&
          breadth >= CFG.minBreadth;

        if (marketThrustOK || marketGrindOK) {
          const cands: { symbol: string; score: number }[] = [];
          for (const symbol of ALPHA_LEADERS) {
            if (!fresh.has(symbol)) continue;
            const tr = this.trackers.get(symbol);
            if (tr === undefined || tr.closes.length <= 125) continue;
            if (
              tr.held ||
              tr.sellsLeft > 0 ||
              tr.cooldown > 0 ||
              tr.entries >= CFG.maxEntriesPerSymbol ||
              tr.losses >= CFG.maxLossesPerSymbol
            ) {
              continue;
            }

            const n = tr.closes.length;
            const c = tr.closes[n - 1]!;
            const r20 = retBps(tr.closes, 20);
            const r60 = retBps(tr.closes, 60);
            const r120 = retBps(tr.closes, 120);
            const r180 = n > 180 ? retBps(tr.closes, 180) : r120;
            const fromOpen = tr.open0 > 0 ? ((c - tr.open0) / tr.open0) * 10_000 : 0;
            const extE60 = tr.e60 > 0 ? ((c - tr.e60) / tr.e60) * 10_000 : 0;
            const ddFromDayHi = tr.dayHi > 0 ? ((tr.dayHi - c) / tr.dayHi) * 10_000 : 0;

            let hi60 = -1;
            for (let k = n - 61; k < n - 1; k++) {
              if (tr.closes[k]! > hi60) hi60 = tr.closes[k]!;
            }
            const nearHi = hi60 > 0 ? ((c - hi60) / hi60) * 10_000 : -9999;
            const er60 = efficiencyRatio(tr.closes, 60);
            const er120 = n > 120 ? efficiencyRatio(tr.closes, 120) : 0;

            const path1 =
              marketThrustOK &&
              r60 >= CFG.p1MinR60 &&
              r60 <= CFG.p1MaxR60 &&
              r120 >= CFG.p1MinR120 &&
              r120 <= CFG.p1MaxR120 &&
              extE60 >= CFG.p1MinExt60 &&
              extE60 <= CFG.p1MaxExt60 &&
              r20 >= CFG.p1MinR20 &&
              nearHi >= CFG.p1MinNearHi &&
              ddFromDayHi <= CFG.p1MaxDdFromDayHi &&
              er60 >= CFG.p1MinER60 &&
              c > tr.e60 &&
              tr.e20 > tr.e60 &&
              c > tr.e180 &&
              fromOpen >= CFG.p1MinFromOpen;

            const path2 =
              marketGrindOK &&
              n > CFG.p2MinBars &&
              r60 >= CFG.p2MinR60 &&
              r60 <= CFG.p2MaxR60 &&
              r120 >= CFG.p2MinR120 &&
              r120 <= CFG.p2MaxR120 &&
              r180 >= CFG.p2MinR180 &&
              extE60 >= CFG.p2MinExt60 &&
              extE60 <= CFG.p2MaxExt60 &&
              r20 >= CFG.p2MinR20 &&
              nearHi >= CFG.p2MinNearHi &&
              ddFromDayHi <= CFG.p2MaxDdFromDayHi &&
              er60 >= CFG.p2MinER60 &&
              er120 >= CFG.p2MinER120 &&
              c > tr.e20 &&
              tr.e20 > tr.e60 &&
              tr.e60 > tr.e180 &&
              fromOpen >= CFG.p2MinFromOpen;

            if (path1 || path2) {
              cands.push({ symbol, score: r60 * (0.6 + er60) });
            }
          }

          cands.sort((a, b) => b.score - a.score);
          let activePositions = 0;
          for (const { symbol } of state.hello.symbols) {
            const tr = this.trackers.get(symbol);
            const qty = state.positions.get(symbol)?.qty ?? 0n;
            if ((tr !== undefined && tr.held) || qty > 0n) activePositions++;
          }
          let slots = Math.min(CFG.maxSlots, maxOpenPositions) - activePositions;
          for (const cand of cands) {
            if (slots <= 0) break;
            const tr = this.trackers.get(cand.symbol)!;
            tr.held = true;
            tr.buysLeft = CFG.entrySlices;
            tr.entries++;
            tr.entryPx = tr.closes[tr.closes.length - 1]!;
            tr.peak = tr.entryPx;
            tr.entryBar = elapsedMin;
            tr.fillQty = 0;
            tr.fillPxQty = 0;
            slots--;
          }
        }
      }
    }

    // 4. Execute TWAP sells first, plus orphan/rejected-sell recovery
    const orders: OrderInput[] = [];
    const needGuardrail = elapsedMin >= CFG.guardrailStartBar && this.filledTrades < CFG.minRequiredTrades;

    for (const { symbol } of state.hello.symbols) {
      if (orders.length >= maxOrders) break;
      if (!fresh.has(symbol)) continue;
      const tr = this.trackers.get(symbol);
      const heldQty = state.positions.get(symbol)?.qty ?? 0n;
      if (heldQty <= 0n) continue;

      if (tr !== undefined && tr.sellsLeft > 0) {
        const k = tr.sellsLeft;
        tr.sellsLeft--;
        const rawSlice = k <= 1 ? heldQty : heldQty / BigInt(k);
        const sellQty = this.resolveSellQty(state, symbol, heldQty, rawSlice, minNotional);
        if (sellQty > 0n) {
          if (sellQty === heldQty) tr.sellsLeft = 0;
          const estVal = state.value(symbol, sellQty);
          const impact = Number(state.impactBps(symbol, estVal) ?? 10n);
          const baseSlip = tr.urgentExit ? CFG.urgentSellSlipBps : CFG.normalSellSlipBps;
          const slip = Math.max(baseSlip, Math.min(400, impact + (tr.urgentExit ? 220 : 140)));
          orders.push({
            side: 'sell',
            symbol,
            qty: sellQty,
            max_slippage_bps: slip,
          });
        }
      } else if ((tr === undefined || !tr.held) && !(needGuardrail && symbol === this.guardrailSymbol)) {
        // Retry rejected exit or close finished guardrail dust immediately
        orders.push({
          side: 'sell',
          symbol,
          qty: heldQty,
          max_slippage_bps: CFG.urgentSellSlipBps,
        });
      }
    }

    // 5. Execute TWAP buys with exact BigInt cash and weightRoom caps
    let cashLeft = state.cash;
    let openSlotsUsed = state.positions.size;
    for (const symbol of ALPHA_LEADERS) {
      if (orders.length >= maxOrders) break;
      if (!fresh.has(symbol)) continue;
      const tr = this.trackers.get(symbol);
      if (tr === undefined || tr.buysLeft <= 0 || !tr.held) continue;

      const heldQty = state.positions.get(symbol)?.qty ?? 0n;
      if (heldQty === 0n && openSlotsUsed >= maxOpenPositions) {
        tr.buysLeft = 0;
        continue;
      }

      const heldVal = state.value(symbol, heldQty);
      const targetVal = (state.equity * CFG.slotWeightBps) / BPS;
      const needed = targetVal > heldVal ? targetVal - heldVal : 0n;
      const rawRoom = state.weightRoom(symbol);
      const safeRoom = rawRoom > 1n ? rawRoom - 1n : 0n;
      const maxBudget = cashLeft < safeRoom ? cashLeft : safeRoom;
      const rem = maxBudget < needed ? maxBudget : needed;

      const k = tr.buysLeft;
      tr.buysLeft--;

      if (rem < minNotional) {
        tr.buysLeft = 0;
        continue;
      }

      let spend = k <= 1 ? rem : rem / BigInt(k);
      if (spend < minNotional) spend = minNotional;
      if (spend > rem) spend = rem;
      if (k <= 1 || rem - spend < minNotional) {
        spend = rem;
        tr.buysLeft = 0;
      }

      const impact = Number(state.impactBps(symbol, spend) ?? 10n);
      const maxSlip = Math.max(CFG.normalBuySlipBps, Math.min(350, impact + 140));
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: spend,
        max_slippage_bps: maxSlip,
      });
      cashLeft -= spend;
      if (heldQty === 0n) openSlotsUsed++;
    }

    // 6. Guardrail safety floor: ensure >= 20 filled trades at minimal cost (~$0.04) on bear/quiet days
    if (needGuardrail && orders.length < maxOrders) {
      const candidateGr =
        fresh.has('QQQX') && !this.trackers.get('QQQX')?.held
          ? 'QQQX'
          : fresh.has('SPYX') && !this.trackers.get('SPYX')?.held
            ? 'SPYX'
            : null;
      if (candidateGr !== null && !orders.some((o) => o.symbol === candidateGr)) {
        this.guardrailSymbol = candidateGr;
        const heldGr = state.positions.get(candidateGr)?.qty ?? 0n;
        if (heldGr > 0n) {
          orders.push({
            side: 'sell',
            symbol: candidateGr,
            qty: heldGr,
            max_slippage_bps: CFG.guardrailSlipBps,
          });
        } else if (elapsedMin < CFG.guardrailLastBuyBar) {
          const probe = (minNotional * 125n) / 100n;
          const room = state.weightRoom(candidateGr);
          if (cashLeft >= probe && room >= probe && openSlotsUsed < maxOpenPositions) {
            orders.push({
              side: 'buy',
              symbol: candidateGr,
              notional_quote_units: probe,
              max_slippage_bps: CFG.guardrailSlipBps,
            });
          }
        }
      }
    }

    return orders;
  }

  private resolveSellQty(
    state: BarsState,
    symbol: string,
    heldQty: bigint,
    desiredSlice: bigint,
    minNotional: bigint,
  ): bigint {
    if (heldQty <= 0n) return 0n;
    if (desiredSlice <= 0n || desiredSlice >= heldQty) return heldQty;
    const sliceVal = state.value(symbol, desiredSlice);
    const remVal = state.value(symbol, heldQty - desiredSlice);
    if (sliceVal < minNotional || remVal < (minNotional * 15n) / 10n) {
      return heldQty;
    }
    return desiredSlice;
  }
}

const bot = new MeridianStockBot();

await runBars({
  onHello(state: BarsState) {
    bot.onHello(state);
  },
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    return bot.onBatch(state, batch);
  },
});
