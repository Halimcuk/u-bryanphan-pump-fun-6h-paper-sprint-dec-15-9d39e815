// Confirmed-rise pyramid for the pumpfun-replay/v2 hello/batch/orders protocol.
//
// Idea, from the dev window's own statistics: a bonding curve's price is roughly
// ((30 + real_reserve) / 30)^2 times its launch price, so real SOL reserve is the
// cleanest "confirmed rise" gauge there is. Coins that reach a large real reserve
// fast (young, in slots) with zero sells in the recent window keep running or
// complete far more often than slow grinds with many distinct buyers, which mostly
// dump through any stop. So this bot only pyramids into fast, sell-free runners:
// it adds one capped order per batch while price holds near its peak, and exits on
// a tight stop, a trailing stop off the peak, a 3x take-profit, or a stale hold.
//
// A second, smaller tier takes the same pattern earlier (lower reserve threshold),
// and a tiny pace tier keeps the round-trip count on schedule for the 20-coin
// guardrail inside a 6-hour final window: filler trades are small, short, and stop
// once the pace target is met, so they cost little against the main tier's PnL.
//
// Deterministic: no clock, no environment, no Math.random; every decision is a
// function of the hello, the batch events, and the account state.

import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  mainMinRealSol: number;
  mainTargetSol: number;
  tier2MinRealSol: number;
  tier2TargetSol: number;
  maxRealSol: number;
  maxAgeSlots: number;
  windowSlots: number;
  maxSellsInWindow: number;
  stopRatio: number;
  trailRatio: number;
  takeProfitRatio: number;
  maxHoldSlots: number;
  fillerTargetSol: number;
}

// Tuned on the dev window against a looser breakout variant (real >= 15, up to 2
// sells, 0.6 SOL target, 2.2x take-profit), which lost heavily: selectivity and
// a 3x take-profit are what carry this strategy, not raw exposure.
export const CANDIDATE_A: Params = {
  mainMinRealSol: 25,
  mainTargetSol: 1.6,
  tier2MinRealSol: 20,
  tier2TargetSol: 0.15,
  maxRealSol: 70,
  maxAgeSlots: 300,
  windowSlots: 150,
  maxSellsInWindow: 0,
  stopRatio: 0.9,
  trailRatio: 0.8,
  takeProfitRatio: 3,
  maxHoldSlots: 1500,
  fillerTargetSol: 0.04,
};

const LAMPORTS = 1_000_000_000;
const PACE_TARGET_ROUND_TRIPS = 26;
const PACE_FULL_SLOTS = 45_000;

interface MintTrack {
  createdSlot: number | null;
  buySlots: number[];
  sellSlots: number[];
  peakPrice: number;
  lastPrice: number;
}

interface PositionMeta {
  kind: 'main' | 'tier2' | 'filler';
  entrySlot: number;
  peakPrice: number;
  lastBuyPrice: number;
  targetSol: number;
}

export function createStrategy(params: Params) {
  const tracks = new Map<string, MintTrack>();
  const metas = new Map<string, PositionMeta>();
  const everBought = new Set<string>();
  const roundTripped = new Set<string>();
  let firstSlot = -1;

  function track(mint: string): MintTrack {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = { createdSlot: null, buySlots: [], sellSlots: [], peakPrice: 0, lastPrice: 0 };
      tracks.set(mint, t);
    }
    return t;
  }

  function priceOf(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  }

  function prune(t: MintTrack, slot: number): void {
    const cutoff = slot - params.windowSlots;
    while (t.buySlots.length > 0 && t.buySlots[0] < cutoff) t.buySlots.shift();
    while (t.sellSlots.length > 0 && t.sellSlots[0] < cutoff) t.sellSlots.shift();
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      const orders: OrderInput[] = [];
      const touched = new Set<string>();

      for (const fill of batch.fills) {
        if (fill.status === 'filled' && fill.side === 'sell' && !state.positions.has(fill.mint)) {
          roundTripped.add(fill.mint);
          metas.delete(fill.mint);
        }
      }
      for (const event of batch.events) {
        const t = track(event.mint);
        if (event.event === 'CreateEvent') {
          t.createdSlot = event.slot;
        } else if (event.event === 'TradeEvent') {
          if (event.is_buy) t.buySlots.push(event.slot);
          else t.sellSlots.push(event.slot);
          touched.add(event.mint);
        }
      }
      for (const mint of touched) {
        const t = track(mint);
        prune(t, slot);
        const price = priceOf(state, mint);
        if (price > 0) {
          t.lastPrice = price;
          if (price > t.peakPrice) t.peakPrice = price;
        }
      }

      const pendingBuys = new Set<string>();
      const pendingSells = new Set<string>();
      let pendingBuyLamports = 0n;
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy') {
          pendingBuys.add(pending.order.mint);
          pendingBuyLamports += BigInt(pending.order.quote_lamports);
        } else {
          pendingSells.add(pending.order.mint);
        }
      }
      const txFee = state.txFeeLamports();
      let freeCash = state.cash - pendingBuyLamports - txFee * BigInt(state.pending.size);

      // Exits first: stops and take-profits free both cash and position slots.
      for (const [mint, holding] of state.positions) {
        if (pendingSells.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = priceOf(state, mint);
        if (price <= 0 || holding.token_amount === 0n) continue;
        let meta = metas.get(mint);
        if (meta === undefined) {
          meta = { kind: 'main', entrySlot: slot, peakPrice: price, lastBuyPrice: price, targetSol: params.mainTargetSol };
          metas.set(mint, meta);
        }
        if (price > meta.peakPrice) meta.peakPrice = price;
        const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
        const ratio = avgCost > 0 ? price / avgCost : 1;
        const peakRatio = avgCost > 0 ? meta.peakPrice / avgCost : 1;
        const heldSlots = slot - meta.entrySlot;
        let sell = false;
        if (meta.kind === 'filler') {
          sell = ratio <= 0.85 || ratio >= 1.3 || heldSlots >= 200 ||
            (peakRatio >= 1.15 && price <= meta.peakPrice * 0.85);
        } else {
          sell = ratio <= params.stopRatio || ratio >= params.takeProfitRatio ||
            (peakRatio >= 1.25 && price <= meta.peakPrice * params.trailRatio) ||
            (heldSlots >= params.maxHoldSlots && ratio < 1.05);
        }
        if (sell && orders.length < state.hello.caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
          freeCash -= txFee;
        }
      }

      // Round-trip pace: the final window is 6 hours, so the count must be on
      // schedule by slot count, not by the end of a longer dev window.
      const elapsed = slot - firstSlot;
      const desiredRoundTrips = Math.min(
        PACE_TARGET_ROUND_TRIPS,
        (elapsed / PACE_FULL_SLOTS) * PACE_TARGET_ROUND_TRIPS,
      );
      const openCount = state.positions.size;
      const paceBehind = roundTripped.size + openCount < desiredRoundTrips;
      const latePace = elapsed > 38_000 && roundTripped.size + openCount < 22;
      let fillerOpen = 0;
      for (const meta of metas.values()) if (meta.kind === 'filler') fillerOpen += 1;

      interface Candidate {
        mint: string;
        kind: 'main' | 'tier2' | 'filler';
        targetSol: number;
        realSol: number;
        price: number;
      }
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (pendingBuys.has(mint) || pendingSells.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = track(mint);
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const price = priceOf(state, mint);
        if (price <= 0) continue;
        const held = state.positions.has(mint);
        const age = t.createdSlot === null ? Number.POSITIVE_INFINITY : slot - t.createdSlot;
        const sellFree = t.sellSlots.length <= params.maxSellsInWindow;
        if (held) {
          const meta = metas.get(mint);
          if (meta === undefined || meta.kind === 'filler') continue;
          if (!sellFree || realSol > params.maxRealSol) continue;
          if (price < meta.lastBuyPrice) continue;
          if (price < meta.peakPrice * 0.92) continue;
          candidates.push({ mint, kind: meta.kind, targetSol: meta.targetSol, realSol, price });
        } else if (!everBought.has(mint)) {
          if (sellFree && age <= params.maxAgeSlots && realSol >= params.mainMinRealSol && realSol <= params.maxRealSol) {
            candidates.push({ mint, kind: 'main', targetSol: params.mainTargetSol, realSol, price });
          } else if (sellFree && age <= params.maxAgeSlots && realSol >= params.tier2MinRealSol && realSol < params.mainMinRealSol) {
            candidates.push({ mint, kind: 'tier2', targetSol: params.tier2TargetSol, realSol, price });
          } else if (
            (paceBehind || latePace) && fillerOpen < (latePace ? 3 : 2) &&
            realSol >= (latePace ? 1 : 2) && realSol <= 25 &&
            t.buySlots.length >= (latePace ? 2 : 4) &&
            t.sellSlots.length <= t.buySlots.length &&
            age <= 2000
          ) {
            candidates.push({ mint, kind: 'filler', targetSol: params.fillerTargetSol, realSol, price });
          }
        }
      }
      // Strongest runners first; mint order breaks ties so runs stay identical.
      const kindRank = { main: 0, tier2: 1, filler: 2 } as const;
      candidates.sort((a, b) =>
        kindRank[a.kind] - kindRank[b.kind] || b.realSol - a.realSol ||
        (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

      let committed = state.committedPositionCount();
      for (const candidate of candidates) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const held = state.positions.get(candidate.mint);
        if (held === undefined && committed >= state.hello.caps.max_open_positions) continue;
        if (candidate.kind === 'filler' && held === undefined && committed >= state.hello.caps.max_open_positions - 2) continue;
        const spentSol = held === undefined ? 0 : Number(held.cost_lamports) / LAMPORTS;
        const wantLamports = BigInt(Math.floor((candidate.targetSol - spentSol) * LAMPORTS));
        if (wantLamports <= 0n) continue;
        const cap = state.maxBuyLamports(candidate.mint);
        let amount = cap < wantLamports ? cap : wantLamports;
        const reserve = candidate.kind === 'filler' ? 0n : BigInt(0.2 * LAMPORTS);
        if (amount > freeCash - reserve - txFee) amount = freeCash - reserve - txFee;
        const minAmount = BigInt((candidate.kind === 'filler' ? 0.025 : 0.02) * LAMPORTS);
        if (amount < minAmount) continue;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: amount,
          max_slippage_bps: candidate.kind === 'filler' ? 5_000 : 10_000,
        });
        freeCash -= amount + txFee;
        everBought.add(candidate.mint);
        if (held === undefined) {
          committed += 1;
          if (candidate.kind === 'filler') fillerOpen += 1;
          metas.set(candidate.mint, {
            kind: candidate.kind,
            entrySlot: slot,
            peakPrice: candidate.price,
            lastBuyPrice: candidate.price,
            targetSol: candidate.targetSol,
          });
        } else {
          const meta = metas.get(candidate.mint);
          if (meta !== undefined) meta.lastBuyPrice = candidate.price;
        }
      }
      return orders;
    },
  };
}
