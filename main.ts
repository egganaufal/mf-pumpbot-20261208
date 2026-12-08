// Pump.fun 6H paper bot: deterministic early-entry scalper for agent-fun/replay/v2.
//
// The harness sends a hello, then one batch per slot carrying that slot's
// events, marks and fills; this bot answers each batch with orders. It only
// uses information delivered up to the current batch (no lookahead), reads no
// clock, no environment and no randomness, and iterates candidates in a
// sorted order, so two executions produce byte-identical action logs.
//
// What the dev window teaches: buying confirmed momentum minutes after a
// coin is created mostly buys the top of its only pump, and pyramiding
// into winners does the same. The least-bad asymmetry is deciding a young
// curve once, the first time real reserves and distinct buyers cross a
// small threshold, and only betting real size when the creator has modest
// skin in the game (0.3-2 SOL bought, not sold) and no single bundled buy
// dominates the curve. Looser coins get only a tiny qualifying ticket,
// paced so a 6h window still reaches 20+ round trips of >= 0.01 SOL.
// Exits are a fixed take-profit, a tight stop, a trailing stop and a time
// stop. Tight buy slippage is a free option: rejected orders pay nothing,
// so fills land near the decision price instead of chasing a 2-slot pump.
// A global equity halt stops new risk long before the 50% drawdown
// guardrail.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- parameters (slots are ~0.4s; 150 slots ~ 1 minute) ----
const EARLY_MIN_REAL_SOL = 2.0; // young curve has attracted real money
const EARLY_MAX_REAL_SOL = 30.0;
const EARLY_MAX_AGE_SLOTS = 600; // ~4 minutes after creation
const EARLY_MIN_TRADES = 6;
const EARLY_MIN_BUYERS = 6;
const EARLY_MAX_PRICE_MULT = 1.9; // not already up 90%+ from the create price
const CREATOR_BUY_MIN_SOL = 0.3; // creator has some skin in the game...
const CREATOR_BUY_MAX_SOL = 2.0; // ...but is not the whole curve
const MAX_SINGLE_BUY_SOL = 1.5; // no single bundled whale buy
const SURVIVOR_MIN_REAL_SOL = 999.0; // survivor entries disabled: they lost big
const SURVIVOR_MAX_REAL_SOL = 56.0;
const SURVIVOR_MAX_AGE_SLOTS = 14000;
const FIRST_STAKE_MAX_SOL = 0.15; // first ticket cap (harness cap usually binds)
const SURVIVOR_STAKE_MAX_SOL = 0.25;
const MAX_POSITION_COST_SOL = 0.35; // total cost ceiling per coin, adds included
const MAX_ADDS = 0; // pyramiding into winners tested worse: it buys the top
const ADD_MIN_GAP_SLOTS = 24;
const MIN_BUY_SOL = 0.012; // guardrail floor is 0.01 SOL per round trip
const TAKE_PROFIT = 0.35;
const STOP_LOSS = -0.12;
const TRAIL_ARM_GAIN = 0.25; // trailing stop arms after +25% peak gain
const TRAIL_DROP = 0.12; // then sell on a 12% fall from the peak price
const TIME_STOP_SLOTS = 900; // ~6 minutes: leave if it has not worked
const STALE_SLOTS = 600; // no trades for ~4 minutes while held: leave
const EQUITY_HALT_SOL = 8.7; // stop new risk below this equity (start: 10)
const TARGET_ROUND_TRIPS = 24; // guardrail needs 20; keep a margin
// Tight buy slippage is a free option: a rejected order pays nothing, so a
// buy only fills near the decision price instead of chasing a 2-slot pump.
// Profit sells are tight for the same reason; loss sells are wide so a
// stop actually gets out.
const BUY_SLIPPAGE_BPS = 200;
const SELL_PROFIT_SLIPPAGE_BPS = 400;
const SELL_LOSS_SLIPPAGE_BPS = 2500;

interface CoinWatch {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  creator: string | null;
  creatorSold: boolean;
  creatorBuySol: number;
  maxBuySol: number;
  crossed: boolean;
  tier: number; // 1 = strict quality, 2 = qualifying-size only
  trades: number;
  buyers: Set<string>;
  lastTradeSlot: number;
  createPrice: number;
  peakPrice: number;
  lastPrice: number;
  recentBuySol: number;
  recentSellSol: number;
  flow: Array<{ slot: number; buySol: number; sellSol: number }>;
  decided: boolean;
}

interface HeldInfo {
  entrySlot: number;
  peakPrice: number;
  peakGain: number;
  adds: number;
  lastBuySlot: number;
  survivor: boolean;
}

const watch = new Map<string, CoinWatch>();
const held = new Map<string, HeldInfo>();
const boughtMints = new Set<string>();
const closedMints = new Set<string>();
const orderKind = new Map<string, 'entry' | 'add' | 'exit'>();
let firstSlot: number | null = null;
let orderSeq = 0;

function nextClientId(kind: 'entry' | 'add' | 'exit'): string {
  orderSeq += 1;
  const id = `${kind}${orderSeq}`;
  orderKind.set(id, kind);
  return id;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return (Number(virtualQuote) / Number(virtualToken)) * 1e9;
}

function watchFor(mint: string, slot: number): CoinWatch {
  let w = watch.get(mint);
  if (w === undefined) {
    w = {
      mint,
      createdSlot: null,
      firstSeenSlot: slot,
      creator: null,
      creatorSold: false,
      creatorBuySol: 0,
      maxBuySol: 0,
      crossed: false,
      tier: 0,
      trades: 0,
      buyers: new Set<string>(),
      lastTradeSlot: slot,
      createPrice: 0,
      peakPrice: 0,
      lastPrice: 0,
      recentBuySol: 0,
      recentSellSol: 0,
      flow: [],
      decided: false,
    };
    watch.set(mint, w);
  }
  return w;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    const w = watchFor(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      w.createdSlot = e.slot;
      w.creator = e.creator;
      w.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      w.lastPrice = w.createPrice;
    } else if (e.event === 'TradeEvent') {
      w.trades += 1;
      w.lastTradeSlot = e.slot;
      const quoteSol = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) {
        w.buyers.add(e.user);
        if (quoteSol > w.maxBuySol) w.maxBuySol = quoteSol;
      }
      if (w.creator !== null && e.user === w.creator) {
        if (e.is_buy) w.creatorBuySol += quoteSol;
        else w.creatorSold = true;
      }
      w.flow.push({ slot: e.slot, buySol: e.is_buy ? quoteSol : 0, sellSol: e.is_buy ? 0 : quoteSol });
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0) {
        w.lastPrice = p;
        if (p > w.peakPrice) w.peakPrice = p;
        if (w.createPrice === 0) w.createPrice = p;
      }
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      // A rejected/failed entry buy never happened: make the coin eligible
      // again so the tight-slippage retry can re-decide at a fresh price.
      if (orderKind.get(f.client_id) === 'entry') {
        const w = watch.get(f.mint);
        if (w !== undefined) w.decided = false;
        held.delete(f.mint);
      }
      continue;
    }
    if (f.side === 'buy') {
      if (Number(BigInt(f.quote_lamports)) / SOL >= 0.01) boughtMints.add(f.mint);
    } else if (boughtMints.has(f.mint)) {
      closedMints.add(f.mint);
    }
  }
  for (const w of watch.values()) {
    while (w.flow.length > 0 && w.flow[0].slot < batch.slot - 300) w.flow.shift();
    let buy = 0;
    let sell = 0;
    for (const f of w.flow) {
      buy += f.buySol;
      sell += f.sellSol;
    }
    w.recentBuySol = buy;
    w.recentSellSol = sell;
  }
}

function markSolOf(state: BotState, mint: string): { mark: number; cost: number } | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined || curve.virtual_token_reserves <= 0n) return null;
  const mark =
    (Number(pos.token_amount) * Number(curve.virtual_quote_reserves)) /
    Number(curve.virtual_token_reserves) /
    SOL;
  return { mark, cost: Number(pos.cost_lamports) / SOL };
}

function equitySol(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const mint of state.positions.keys()) {
    const m = markSolOf(state, mint);
    if (m !== null) equity += m.mark * 0.97; // haircut for sell fees/impact
  }
  return equity;
}

function hasPending(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function exitOrders(state: BotState, batch: Batch, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const mint of [...state.positions.keys()].sort()) {
    if (orders.length >= budget) break;
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    const info = held.get(mint);
    if (pos === undefined || curve === undefined || curve.complete) continue;
    if (hasPending(state, mint, 'sell')) continue;
    const m = markSolOf(state, mint);
    if (m === null || m.cost <= 0) continue;
    const gain = m.mark / m.cost - 1;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (info !== undefined) {
      if (price > info.peakPrice) info.peakPrice = price;
      if (gain > info.peakGain) info.peakGain = gain;
    }
    const age = info === undefined ? 0 : batch.slot - info.entrySlot;
    const w = watch.get(mint);
    const quietFor = w === undefined ? 0 : batch.slot - w.lastTradeSlot;

    let sell = false;
    if (gain >= TAKE_PROFIT) sell = true;
    else if (gain <= STOP_LOSS) sell = true;
    else if (
      info !== undefined &&
      info.peakGain >= TRAIL_ARM_GAIN &&
      info.peakPrice > 0 &&
      price <= info.peakPrice * (1 - TRAIL_DROP)
    ) {
      sell = true;
    } else if (age >= TIME_STOP_SLOTS && gain < 0.1) sell = true;
    else if (quietFor >= STALE_SLOTS && age >= 240) sell = true;
    else if (w !== undefined && w.creatorSold && gain < 0.02 && age >= 90) sell = true;

    if (sell) {
      orders.push({
        side: 'sell',
        client_id: nextClientId('exit'),
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: gain >= 0 ? SELL_PROFIT_SLIPPAGE_BPS : SELL_LOSS_SLIPPAGE_BPS,
      });
      held.delete(mint);
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  stakeSol: number;
  survivor: boolean;
}

function entryCandidates(state: BotState, batch: Batch, relaxed: boolean, allowLoose: boolean): Candidate[] {
  const out: Candidate[] = [];
  for (const mint of [...watch.keys()].sort()) {
    const w = watch.get(mint);
    if (w === undefined || w.decided || held.has(mint) || state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const created = w.createdSlot ?? w.firstSeenSlot;
    const age = batch.slot - created;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    if (capSol < MIN_BUY_SOL) continue;

    // Decide once, on the first batch where the curve crosses the money
    // and buyer thresholds: a coin that fails the quality filters then is
    // skipped for good, not reconsidered after it has pumped further.
    const crossing =
      age <= (relaxed ? 1200 : EARLY_MAX_AGE_SLOTS) &&
      realSol >= EARLY_MIN_REAL_SOL &&
      w.buyers.size >= EARLY_MIN_BUYERS;
    if (crossing && !w.crossed) {
      w.crossed = true;
      const base =
        realSol <= EARLY_MAX_REAL_SOL &&
        w.trades >= EARLY_MIN_TRADES &&
        !w.creatorSold &&
        (w.createPrice <= 0 || w.lastPrice <= w.createPrice * EARLY_MAX_PRICE_MULT);
      const strict =
        base &&
        w.creatorBuySol >= CREATOR_BUY_MIN_SOL &&
        w.creatorBuySol < CREATOR_BUY_MAX_SOL &&
        w.maxBuySol < MAX_SINGLE_BUY_SOL;
      const loose = base && w.creatorBuySol < 3.5 && w.maxBuySol < 2.5;
      if (strict) w.tier = 1;
      else if (loose) w.tier = 2;
      else w.decided = true;
    }
    const early =
      w.crossed && !w.decided && age <= EARLY_MAX_AGE_SLOTS + 300 && (w.tier === 1 || allowLoose);
    const survivor =
      realSol >= SURVIVOR_MIN_REAL_SOL &&
      realSol <= SURVIVOR_MAX_REAL_SOL &&
      age <= SURVIVOR_MAX_AGE_SLOTS &&
      w.recentBuySol > w.recentSellSol &&
      (w.peakPrice <= 0 || w.lastPrice >= w.peakPrice * 0.85);
    if (!early && !survivor) continue;

    if (survivor && !early) {
      const stakeSol = Math.min(SURVIVOR_STAKE_MAX_SOL, capSol);
      // Survivors outrank fresh snipes: real size is available here.
      out.push({ mint, score: 100 + realSol, stakeSol, survivor: true });
    } else {
      // Strict-quality coins get full size; loose coins only a qualifying
      // ticket, so the 20-coin guardrail is met without betting on them.
      const stakeSol = w.tier === 1 ? Math.min(FIRST_STAKE_MAX_SOL, capSol) : Math.min(0.016, capSol);
      // First come, first served within a tier: ranking by velocity
      // systematically picks the coin that has already pumped hardest.
      const score = (w.tier === 1 ? 1e12 : 0) - created;
      out.push({ mint, score, stakeSol, survivor: false });
    }
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

function addOrders(
  state: BotState,
  batch: Batch,
  orders: OrderInput[],
  maxOrders: number,
  freeSol: number,
  txSol: number,
): number {
  for (const mint of [...state.positions.keys()].sort()) {
    if (orders.length >= maxOrders) break;
    const info = held.get(mint);
    const curve = state.curves.get(mint);
    const w = watch.get(mint);
    if (info === undefined || curve === undefined || w === undefined || curve.complete) continue;
    if (info.adds >= MAX_ADDS || batch.slot - info.lastBuySlot < ADD_MIN_GAP_SLOTS) continue;
    if (hasPending(state, mint, 'buy') || hasPending(state, mint, 'sell')) continue;
    const m = markSolOf(state, mint);
    if (m === null || m.cost <= 0) continue;
    const gain = m.mark / m.cost - 1;
    if (gain < 0.04) continue; // only pyramid a position that is winning
    if (w.recentBuySol < w.recentSellSol * 1.2) continue; // flow still supportive
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol > 70) continue; // too close to migration to add
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const roomSol = MAX_POSITION_COST_SOL - m.cost;
    const addSol = Math.min(capSol, roomSol, 0.12);
    if (addSol < MIN_BUY_SOL || freeSol < addSol + txSol) continue;
    orders.push({
      side: 'buy',
      client_id: nextClientId('add'),
      mint,
      quote_lamports: BigInt(Math.floor(addSol * SOL)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    info.adds += 1;
    info.lastBuySlot = batch.slot;
    freeSol -= addSol + txSol;
  }
  return freeSol;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot === null) firstSlot = batch.slot;
  ingest(batch);
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const orders = exitOrders(state, batch, maxOrders);

  const elapsed = batch.slot - firstSlot;
  const needQualifying = closedMints.size + held.size < TARGET_ROUND_TRIPS;
  const behindPace = needQualifying && elapsed > 15000 && closedMints.size < 10;
  const equity = equitySol(state);
  if (equity < EQUITY_HALT_SOL && !needQualifying) return orders;

  const txSol = Number(state.txFeeLamports()) / SOL;
  let freeSol = Number(state.freeCashLamports()) / SOL;
  if (equity >= EQUITY_HALT_SOL) {
    freeSol = addOrders(state, batch, orders, maxOrders, freeSol, txSol);
  }

  let slotsFree = Math.min(5, state.hello.caps.max_open_positions) - state.committedPositionCount();
  if (slotsFree <= 0) return orders;
  // Loose-tier tickets only while qualifying round trips are behind the
  // pace a 6h window (~54k slots) needs for 24 round trips, plus buffer.
  const paceNeed = (TARGET_ROUND_TRIPS * Math.min(elapsed, 45000)) / 45000;
  const allowLoose = closedMints.size + held.size < paceNeed + 6;
  const candidates = entryCandidates(state, batch, behindPace, allowLoose);
  for (const c of candidates) {
    if (orders.length >= maxOrders || slotsFree <= 0) break;
    let stakeSol = c.stakeSol;
    if (equity < EQUITY_HALT_SOL) stakeSol = Math.min(stakeSol, 0.02); // qualifying size only
    if (stakeSol < MIN_BUY_SOL || freeSol < stakeSol + txSol) continue;
    orders.push({
      side: 'buy',
      client_id: nextClientId('entry'),
      mint: c.mint,
      quote_lamports: BigInt(Math.floor(stakeSol * SOL)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    const w = watch.get(c.mint);
    if (w !== undefined) w.decided = true;
    held.set(c.mint, {
      entrySlot: batch.slot,
      peakPrice: 0,
      peakGain: 0,
      adds: 0,
      lastBuySlot: batch.slot,
      survivor: c.survivor,
    });
    freeSol -= stakeSol + txSol;
    slotsFree -= 1;
  }
  return orders;
}

await runBot({ onBatch });
