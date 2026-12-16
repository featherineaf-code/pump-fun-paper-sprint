// Selective momentum rotation on pump.fun bonding curves (paper replay).
//
// Idea: most new coins die; the few that run show it early with deep real reserves and
// one-sided buy flow while still young. This bot only buys that signature, exits fast,
// and never re-enters a coin. Selectivity is the edge: fees are ~1.25% a side plus tx
// fees, so churn bleeds. A pace guard relaxes the entry bar late in the window if the
// 20-coin round-trip guardrail is at risk.
//
// Entry (all must hold):
//   - coin created in-window, age <= ~8 minutes (1200 slots)
//   - real SOL reserve >= 15 SOL (order cap then allows a real ticket)
//   - price up >= 80% from creation but < 4x, still within 12% of its peak
//   - >= 25 trades seen
//   - last ~2 minutes: buy flow >= 5 SOL and >= 90% of total flow
// Ticket: up to 0.15 SOL, smaller when the coin already ran far; capped by the
// 1%-of-reserve order cap and free cash.
//
// Exit (sell all): take profit +25%, stop -10%, trailing stop armed at +15% with
// 10% giveback, max hold ~4 minutes, or flow flips to sell-dominated.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const MAX_AGE_SLOTS = 1200; // ~8 min at 0.4s/slot
const FLOW_WINDOW_SLOTS = 300; // ~2 min
const MAX_HOLD_SLOTS = 600; // ~4 min
const MIN_RESERVE = 15 * SOL;
const TICKET = 0.15 * SOL;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 3000;

interface Coin {
  createdSlot: number;
  startPrice: number;
  peakPrice: number;
  price: number;
  trades: number;
  flow: { slot: number; buy: number; sell: number }[];
  buyFlow: number;
  sellFlow: number;
}

interface Held {
  firstSlot: number;
  peakRatio: number;
  selling: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
const buyPending = new Set<string>();
let firstSlot = -1;
let batches = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function pruneFlow(c: Coin, slot: number): void {
  const cutoff = slot - FLOW_WINDOW_SLOTS;
  while (c.flow.length > 0 && c.flow[0].slot < cutoff) {
    const f = c.flow.shift()!;
    c.buyFlow -= f.buy;
    c.sellFlow -= f.sell;
  }
}

await runBot({
  onBatch(state, batch) {
    batches++;
    if (firstSlot < 0) firstSlot = batch.slot;
    const slot = batch.slot;
    const orders: OrderInput[] = [];

    // Track coins from this batch's events.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        coins.set(e.mint, {
          createdSlot: e.slot, startPrice: p, peakPrice: p, price: p,
          trades: 0, flow: [], buyFlow: 0, sellFlow: 0,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (!c) continue; // created before window: age unknown, never bought
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          c.price = p;
          if (p > c.peakPrice) c.peakPrice = p;
        }
        c.trades++;
        const amt = Number(BigInt(e.quote_amount));
        const rec = { slot: e.slot, buy: e.is_buy ? amt : 0, sell: e.is_buy ? 0 : amt };
        c.flow.push(rec);
        c.buyFlow += rec.buy;
        c.sellFlow += rec.sell;
        pruneFlow(c, slot);
      }
    }

    // Fills: remember coins we actually bought; clear pending marks.
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        buyPending.delete(f.mint);
        if (f.status === 'filled') everBought.add(f.mint);
      }
    }

    // Exits first: free the position slots before considering entries.
    for (const [mint, pos] of state.positions) {
      let h = held.get(mint);
      if (!h) {
        h = { firstSlot: slot, peakRatio: 1, selling: false };
        held.set(mint, h);
      }
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      let price = c?.price ?? 0;
      if (curve && curve.virtual_token_reserves > 0n) {
        price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      }
      const entryPrice = pos.token_amount > 0n
        ? Number(pos.cost_lamports) / Number(pos.token_amount)
        : 0;
      const ratio = entryPrice > 0 && price > 0 ? price / entryPrice : 1;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      if (c) pruneFlow(c, slot);
      const flowFlip = c !== undefined && c.sellFlow > 0.5 * SOL && c.sellFlow > 2 * c.buyFlow;
      const exit =
        ratio >= 1.25 || // take profit
        ratio <= 0.9 || // stop loss
        (h.peakRatio >= 1.15 && ratio <= h.peakRatio * 0.9) || // trailing
        slot - h.firstSlot >= MAX_HOLD_SLOTS || // time stop
        flowFlip;
      const sellPending = [...state.pending.values()].some(
        (p) => p.order.side === 'sell' && p.order.mint === mint,
      );
      if (exit && !sellPending && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell', mint, token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        h.selling = true;
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // Entries.
    const elapsed = slot - firstSlot;
    const distinct = everBought.size + buyPending.size;
    // Pace guard: 6h window is ~54000 slots; relax if behind the 20-coin bar.
    let relax = 0;
    if (elapsed > 40000 && distinct < 20) relax = 3;
    else if (elapsed > 30000 && distinct < 16) relax = 2;
    else if (elapsed > 15000 && distinct < 10) relax = 1;

    const minReserve = relax >= 3 ? 5 * SOL : relax >= 2 ? 8 * SOL : MIN_RESERVE;
    const minUp = relax >= 3 ? 0.2 : relax >= 2 ? 0.4 : relax >= 1 ? 0.6 : 0.8;
    const minFlow = relax >= 3 ? 1 * SOL : relax >= 2 ? 2 * SOL : relax >= 1 ? 3 * SOL : 5 * SOL;
    const minBuyShare = relax >= 3 ? 0.6 : relax >= 2 ? 0.75 : 0.9;
    const minTrades = relax >= 3 ? 8 : relax >= 2 ? 15 : 25;
    const maxAge = relax >= 3 ? 4500 : relax >= 2 ? 3000 : MAX_AGE_SLOTS;

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    // Candidates from this batch's trades, strongest buy flow first.
    const seen = new Set<string>();
    const candidates: { mint: string; c: Coin }[] = [];
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
      seen.add(e.mint);
      const c = coins.get(e.mint);
      if (c) candidates.push({ mint: e.mint, c });
    }
    candidates.sort((a, b) => b.c.buyFlow - a.c.buyFlow);

    for (const { mint, c } of candidates) {
      if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (everBought.has(mint) || buyPending.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (slot - c.createdSlot > maxAge) continue;
      if (Number(curve.real_quote_reserves) < minReserve) continue;
      if (c.trades < minTrades || c.startPrice <= 0) continue;
      const up = c.price / c.startPrice;
      if (up < 1 + minUp || up >= 4) continue;
      if (c.price < c.peakPrice * 0.88) continue; // already rolling over
      pruneFlow(c, slot);
      const totalFlow = c.buyFlow + c.sellFlow;
      if (c.buyFlow < minFlow || totalFlow <= 0) continue;
      if (c.buyFlow / totalFlow < minBuyShare) continue;

      const cap = state.maxBuyLamports(mint);
      let ticket = BigInt(Math.floor(up > 2.5 ? TICKET * 0.55 : TICKET));
      if (ticket > cap) ticket = cap;
      if (ticket < BigInt(0.02 * SOL)) continue; // too small to matter after fees
      if (free < ticket + tx) continue;
      orders.push({
        side: 'buy', mint, quote_lamports: ticket,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      buyPending.add(mint);
      free -= ticket + tx;
      slotsFree--;
    }

    // Occasional cleanup so the coin map stays small on long windows.
    if (batches % 2000 === 0) {
      for (const [mint, c] of coins) {
        if (slot - c.createdSlot > 6000 && !state.positions.has(mint)) coins.delete(mint);
      }
    }

    return orders;
  },
});
