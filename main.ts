// Deterministic pump.fun paper-trading bot for a 6-hour forward replay.
//
// Idea, in one line: most fresh bonding curves die quietly, a minority catch a
// burst of distinct buyers and run; this bot only pays for the burst after it
// is visible in the trade stream, sizes by how much real SOL the curve has
// already attracted, and leaves on a fixed ladder of exits instead of hoping.
//
// Entry needs all of these at decision time:
//   - the curve is young but no longer brand new, and already holds enough
//     real SOL that the per-order size cap allows a meaningful stake;
//   - price has multiplied off its creation price, but not so far that the
//     move is already spent;
//   - recent flow is buy-dominated, spread over several distinct buyers, and
//     price is still rising over a short lookback (no buying a local top that
//     has already rolled over).
// Exits are mechanical: hard stop, take-profit, trailing stop once a gain is
// worth protecting, a time stop for positions that go nowhere, and an early
// exit when sell flow takes over or the curve nears completion.
//
// Guardrail awareness: the competition wants round trips of at least 0.01 SOL
// on at least 20 coins, drawdown at most 50%, and net PnL above zero. Stakes
// are kept well above 0.01 SOL, at most five positions are ever open, and if
// the round-trip count is behind schedule late in the window the entry bar is
// lowered (smaller stakes, weaker momentum) so the bar is met without betting
// the bankroll on filler trades.
//
// Determinism: no clock, no environment, no randomness. Every decision is a
// pure function of the batches seen so far, in batch order.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry tuning -----------------------------------------------------------
const MIN_REAL_SOL = 2.0; // curve must already hold this much real SOL
const MAX_REAL_SOL = 62.0; // past this the easy part of the curve is gone
const MIN_AGE_SLOTS = 4;
const MAX_AGE_SLOTS = 2400; // ~16 minutes of slots; older bursts are stale
const MIN_GAIN_FROM_CREATE = 2.2; // price multiple vs creation price
const MAX_GAIN_FROM_CREATE = 14.0;
const MIN_TRADES = 8;
const MIN_RECENT_BUYERS = 14;
const MIN_BUY_SELL_RATIO = 2.6; // decayed recent buy volume / sell volume
const MIN_RECENT_BUY_SOL = 0.55; // decayed recent buy volume floor
const LOOKBACK_SLOTS = 45;
const MIN_LOOKBACK_GAIN = 1.06; // still rising over the lookback
const MAX_LOOKBACK_GAIN = 1.4; // but not a vertical blow-off in one breath
const MAX_STAKE_SOL = 0.6;
const MIN_STAKE_SOL = 0.02; // comfortably above the 0.01 round-trip floor
const BUY_SLIPPAGE_BPS = 400;

// ---- exit tuning ------------------------------------------------------------
const STOP_LOSS = 0.9; // exit at -10%: momentum that fails, fails fast
const TAKE_PROFIT = 1.65; // exit at +65%
const TRAIL_ARM = 1.2; // trailing stop arms once +20% has been seen
const TRAIL_GIVEBACK = 0.9; // then exit on a 10% fall from the peak
const TIME_STOP_SLOTS = 1100; // ~7 minutes with nothing to show: leave
const TIME_STOP_MAX_GAIN = 1.1;
const FLOW_EXIT_RATIO = 0.55; // decayed buys below this share of sells: leave
const COMPLETION_EXIT_REAL_SOL = 74.0;
const SELL_SLIPPAGE_BPS = 700;

// ---- guardrail pacing -------------------------------------------------------
const ROUND_TRIP_TARGET = 24; // a little above the 20-coin bar
const RELAX_AFTER_SLOTS = 9000; // pacing check starts here (see below)
const RELAX_MIN_GAIN = 1.35;
const RELAX_MIN_BUYERS = 8;
const RELAX_MIN_REAL_SOL = 1.2;
const RELAX_MAX_STAKE_SOL = 0.05;

interface Coin {
  createdSlot: number;
  createPrice: number;
  lastPrice: number;
  trades: number;
  buyVol: number; // decayed, SOL
  sellVol: number; // decayed, SOL
  lastFlowSlot: number;
  recentBuyers: Map<string, number>; // buyer -> last slot seen
  history: Array<[number, number]>; // [slot, price], pruned to lookback span
  entered: boolean;
  cooldownUntilSlot: number; // after a rejected/failed buy, wait before retrying
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  exitSent: boolean;
}

const coins = new Map<string, Coin>();
const roundTripped = new Set<string>();
let firstSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function decay(coin: Coin, slot: number): void {
  const dt = slot - coin.lastFlowSlot;
  if (dt <= 0) return;
  const f = Math.exp(-dt / 90); // ~36-second half-life-ish flow memory
  coin.buyVol *= f;
  coin.sellVol *= f;
  coin.lastFlowSlot = slot;
  for (const [buyer, seen] of coin.recentBuyers) {
    if (slot - seen > 160) coin.recentBuyers.delete(buyer);
  }
}

function lookbackGain(coin: Coin, slot: number): number {
  // Price now vs the oldest sample at or before slot-LOOKBACK (or the oldest
  // sample we have when the coin is younger than the lookback).
  let base = coin.history.length > 0 ? coin.history[0][1] : coin.createPrice;
  for (const [s, p] of coin.history) {
    if (s <= slot - LOOKBACK_SLOTS) base = p;
    else break;
  }
  return base > 0 ? coin.lastPrice / base : 1;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold fills into position bookkeeping: entry price from the actual buy
    // fill (fees included), round trips counted on filled sells.
    for (const fill of batch.fills) {
      const coin = coins.get(fill.mint);
      if (fill.status !== 'filled') {
        if (coin && fill.side === 'sell') coin.exitSent = false;
        if (coin && fill.side === 'buy') {
          // A refused buy is not an entry: allow one later retry, but not
          // immediately, so a repeatedly failing order cannot bleed tx fees.
          coin.entered = false;
          coin.cooldownUntilSlot = slot + 240;
        }
        continue;
      }
      if (fill.side === 'buy' && coin) {
        const tokens = Number(BigInt(fill.token_amount));
        const spent = Number(BigInt(fill.quote_lamports));
        if (tokens > 0) {
          coin.entryPrice = spent / tokens;
          coin.entrySlot = slot;
          coin.peakPrice = Math.max(coin.lastPrice, coin.entryPrice);
        }
      }
      if (fill.side === 'sell') {
        roundTripped.add(fill.mint);
        if (coin) coin.exitSent = false;
      }
    }

    // Fold events into per-coin flow statistics. Only coins touched by this
    // batch can newly qualify for entry (price and flow move only on their
    // own trades), so entry evaluation stays proportional to batch size,
    // not to every coin ever seen.
    const touched = new Set<string>();
    for (const e of batch.events) {
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          coins.set(e.mint, {
            createdSlot: slot,
            createPrice: p,
            lastPrice: p,
            trades: 0,
            buyVol: 0,
            sellVol: 0,
            lastFlowSlot: slot,
            recentBuyers: new Map(),
            history: [[slot, p]],
            entered: false,
            cooldownUntilSlot: -1,
            entryPrice: 0,
            entrySlot: -1,
            peakPrice: p,
            exitSent: false,
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let coin = coins.get(e.mint);
      if (!coin) {
        // First seen mid-life (created before the window): anchor on the
        // first observed price and treat the coin as already old, so it can
        // only qualify through the relaxed late-window path.
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        coin = {
          createdSlot: slot - MAX_AGE_SLOTS - 1,
          createPrice: p,
          lastPrice: p,
          trades: 0,
          buyVol: 0,
          sellVol: 0,
          lastFlowSlot: slot,
          recentBuyers: new Map(),
          history: [[slot, p]],
          entered: false,
          cooldownUntilSlot: -1,
          entryPrice: 0,
          entrySlot: -1,
          peakPrice: p,
          exitSent: false,
        };
        coins.set(e.mint, coin);
      }
      decay(coin, slot);
      const amountSol = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) {
        coin.buyVol += amountSol;
        coin.recentBuyers.set(e.user, slot);
      } else {
        coin.sellVol += amountSol;
      }
      coin.trades += 1;
      coin.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (coin.lastPrice > coin.peakPrice && coin.entrySlot >= 0) coin.peakPrice = coin.lastPrice;
      coin.history.push([slot, coin.lastPrice]);
      while (coin.history.length > 2 && coin.history[1][0] <= slot - LOOKBACK_SLOTS - 30) {
        coin.history.shift();
      }
    }

    const pendingBuys = new Set<string>();
    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
      else pendingSells.add(p.order.mint);
    }

    // ---- exits first: freeing a slot matters more than opening one --------
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSells.has(mint)) continue;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete) continue;
      decay(coin, slot);
      const mark = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (mark > 0) coin.lastPrice = mark;
      if (coin.entryPrice <= 0) coin.entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (coin.lastPrice > coin.peakPrice) coin.peakPrice = coin.lastPrice;
      const gain = coin.entryPrice > 0 ? coin.lastPrice / coin.entryPrice : 1;
      const peakGain = coin.entryPrice > 0 ? coin.peakPrice / coin.entryPrice : 1;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const heldSlots = coin.entrySlot >= 0 ? slot - coin.entrySlot : 0;
      const flowRatio = coin.buyVol / Math.max(coin.sellVol, 0.001);

      const shouldExit =
        gain <= STOP_LOSS ||
        gain >= TAKE_PROFIT ||
        (peakGain >= TRAIL_ARM && coin.lastPrice <= coin.peakPrice * TRAIL_GIVEBACK) ||
        (heldSlots >= TIME_STOP_SLOTS && gain <= TIME_STOP_MAX_GAIN) ||
        (heldSlots >= 120 && gain < 1.15 && flowRatio < FLOW_EXIT_RATIO && coin.sellVol > 0.25) ||
        realSol >= COMPLETION_EXIT_REAL_SOL;
      if (!shouldExit) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      coin.exitSent = true;
    }

    // ---- entries -----------------------------------------------------------
    const paceTarget = Math.min(ROUND_TRIP_TARGET, (elapsed / 45000) * ROUND_TRIP_TARGET);
    const relaxed = elapsed >= RELAX_AFTER_SLOTS && roundTripped.size < paceTarget;
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch free their slot only after they fill, so they do
    // not count here; committedPositionCount already reflects reality.
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    // Rank candidates by a simple momentum score so a batch with several
    // qualifiers spends its slots on the strongest flow, deterministically
    // (score desc, then mint asc as the tie-break).
    interface Candidate { mint: string; coin: Coin; score: number; stake: bigint }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      const coin = coins.get(mint);
      if (!coin) continue;
      if (coin.entered || slot < coin.cooldownUntilSlot || pendingBuys.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const age = slot - coin.createdSlot;
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < (relaxed ? RELAX_MIN_REAL_SOL : MIN_REAL_SOL) || realSol > MAX_REAL_SOL) continue;
      if (coin.trades < MIN_TRADES) continue;
      decay(coin, slot);
      const gainFromCreate = coin.createPrice > 0 ? coin.lastPrice / coin.createPrice : 0;
      if (gainFromCreate < (relaxed ? RELAX_MIN_GAIN : MIN_GAIN_FROM_CREATE)) continue;
      if (gainFromCreate > MAX_GAIN_FROM_CREATE) continue;
      if (coin.recentBuyers.size < (relaxed ? RELAX_MIN_BUYERS : MIN_RECENT_BUYERS)) continue;
      if (coin.buyVol < MIN_RECENT_BUY_SOL) continue;
      if (coin.buyVol < coin.sellVol * MIN_BUY_SELL_RATIO) continue;
      const lb = lookbackGain(coin, slot);
      if (lb < MIN_LOOKBACK_GAIN || lb > MAX_LOOKBACK_GAIN) continue;

      const cap = state.maxBuyLamports(mint);
      const stakeCapSol = relaxed ? RELAX_MAX_STAKE_SOL : MAX_STAKE_SOL;
      // Scale the stake with proven demand: a curve holding 30 real SOL has
      // shown more than one holding 3, and the size cap (1% of real reserve)
      // usually binds first anyway.
      const wantedSol = Math.min(stakeCapSol, 0.06 + realSol * 0.012);
      let stake = BigInt(Math.floor(wantedSol * SOL));
      if (stake > cap) stake = cap;
      if (stake < BigInt(Math.floor(MIN_STAKE_SOL * SOL))) continue;
      const score = coin.buyVol * Math.min(lb, 2) * Math.min(gainFromCreate, 6);
      candidates.push({ mint, coin, score, stake });
    }
    candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));

    for (const c of candidates) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      if (freeCash < c.stake + txFee) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: c.stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      c.coin.entered = true;
      freeCash -= c.stake + txFee;
      slotsFree -= 1;
    }

    // Prune dead candidates so the map stays small over 54k slots. Held or
    // entered coins are kept; their bookkeeping is tiny.
    if (slot % 512 === 0) {
      for (const [mint, coin] of coins) {
        if (!coin.entered && slot - coin.createdSlot > MAX_AGE_SLOTS + 600) coins.delete(mint);
      }
    }

    return orders;
  },
});
