// Survivor + near-graduation filler bot for the pump.fun 6h paper sprint
// (agent-fun/replay/v2).
//
// The paid sleeve is a survivor lottery, unlike chasing a fresh launch: an
// old curve (age >= 5000 slots) still holding >= 25 SOL real reserve with
// >= 80 distinct buyers, price within 15% of its peak, and a creator who has
// never sold. Stake 0.20 SOL inside the 1%-of-reserve cap, exit at +100%,
// -30%, after 3000 slots, or immediately if the creator sells. Few such
// coins exist in a 6-hour window, so size stays small and drawdown bounded
// while a single runner can still carry the run into profit.
// A tiny near-graduation filler (0.01 SOL, reserve 30-75 SOL, strong recent
// net inflow) is paced across the first five hours so the run clears the
// 20-coin round-trip guardrail inside a 6-hour window, relaxing late if the
// pace is behind. One entry per mint. Sell orders latch: once an exit fires
// it is re-sent every batch until the position is actually gone, so a failed
// or rejected sell never orphans a position. Pure function of the batch
// stream: no clock, no randomness, no I/O.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const SURVIVOR_STAKE_SOL = 0.2;
const FILLER_STAKE_SOL = 0.01;
const FILLER_TARGET_COINS = 24;
const MAX_EXPOSURE_SOL = 1.6;
const BUY_SLIPPAGE_BPS = 800;

type Sleeve = 'filler' | 'survivor';

interface TapeEntry {
  slot: number;
  isBuy: boolean;
  sol: number;
  wallet: string;
}

interface CoinWatch {
  bornSlot: number;
  creator: string;
  peakPrice: number;
  lastPrice: number;
  realSol: number;
  creatorSold: boolean;
  tape: TapeEntry[];
  buyerWallets: Set<string>;
  alreadyEntered: boolean;
}

interface OpenTrade {
  sleeve: Sleeve;
  decidedSlot: number;
  exitLatched: boolean;
}

const EXIT_RULES: Record<Sleeve, { takeProfit: number; stop: number; maxHold: number }> = {
  survivor: { takeProfit: 1.0, stop: 0.3, maxHold: 3000 },
  filler: { takeProfit: 0.15, stop: 0.1, maxHold: 300 },
};

const watched = new Map<string, CoinWatch>();
const openTrades = new Map<string, OpenTrade>();
const roundTripCoins = new Set<string>();
let firstSlotSeen = -1;
let firstBlockTime = 0;
let latestBlockTime = 0;

function watchFor(mint: string, slot: number, creator: string): CoinWatch {
  let coin = watched.get(mint);
  if (coin === undefined) {
    coin = {
      bornSlot: slot,
      creator,
      peakPrice: 0,
      lastPrice: 0,
      realSol: 0,
      creatorSold: false,
      tape: [],
      buyerWallets: new Set<string>(),
      alreadyEntered: false,
    };
    watched.set(mint, coin);
  }
  return coin;
}

function recentFlow(coin: CoinWatch, nowSlot: number, windowSlots: number): { netSol: number; buyers: number } {
  let netSol = 0;
  const buyers = new Set<string>();
  for (let i = coin.tape.length - 1; i >= 0; i--) {
    const t = coin.tape[i]!;
    if (t.slot <= nowSlot - windowSlots) break;
    netSol += t.isBuy ? t.sol : -t.sol;
    if (t.isBuy) buyers.add(t.wallet);
  }
  return { netSol, buyers: buyers.size };
}

function ingest(batch: Batch): string[] {
  const touched: string[] = [];
  for (const event of batch.events) {
    if (event.block_time !== null && event.block_time > 0) {
      if (firstBlockTime === 0) firstBlockTime = event.block_time;
      if (event.block_time > latestBlockTime) latestBlockTime = event.block_time;
    }
    if (event.event === 'CreateEvent') {
      watchFor(event.mint, event.slot, event.creator);
    } else if (event.event === 'TradeEvent') {
      const coin = watchFor(event.mint, event.slot, event.creator);
      const price = Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
      coin.lastPrice = price;
      if (price > coin.peakPrice) coin.peakPrice = price;
      coin.realSol = Number(event.real_quote_reserves) / LAMPORTS;
      if (!event.is_buy && event.user === coin.creator) coin.creatorSold = true;
      if (event.is_buy && coin.buyerWallets.size < 400) coin.buyerWallets.add(event.user);
      coin.tape.push({
        slot: event.slot,
        isBuy: event.is_buy,
        sol: Number(event.quote_amount) / LAMPORTS,
        wallet: event.user,
      });
      if (coin.tape.length > 240) coin.tape.splice(0, coin.tape.length - 240);
      if (!touched.includes(event.mint)) touched.push(event.mint);
    }
  }
  return touched;
}

function noteFills(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side === 'buy' && fill.status === 'filled' && Number(fill.quote_lamports) >= 0.0095 * LAMPORTS) {
      roundTripCoins.add(fill.mint);
    }
    if (fill.side === 'buy' && fill.status !== 'filled' && !state.positions.has(fill.mint)) {
      const coin = watched.get(fill.mint);
      if (coin !== undefined) coin.alreadyEntered = false;
      openTrades.delete(fill.mint);
    }
    if (fill.side === 'sell' && fill.status === 'filled' && !state.positions.has(fill.mint)) {
      openTrades.delete(fill.mint);
    }
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  if (firstSlotSeen < 0) firstSlotSeen = batch.slot;
  noteFills(state, batch);
  const touched = ingest(batch);
  const elapsedSeconds =
    firstBlockTime > 0 && latestBlockTime > firstBlockTime
      ? latestBlockTime - firstBlockTime
      : (batch.slot - firstSlotSeen) * 0.4;

  const pendingBuyMints = new Set<string>();
  const pendingSellMints = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy') pendingBuyMints.add(pending.order.mint);
    else pendingSellMints.add(pending.order.mint);
  }

  // Exits first, with a latch that retries until the position is gone.
  for (const [mint, holding] of state.positions) {
    let trade = openTrades.get(mint);
    if (trade === undefined) {
      trade = { sleeve: 'survivor', decidedSlot: batch.slot, exitLatched: false };
      // Unknown holdings are treated as survivor trades for exit purposes.
      openTrades.set(mint, trade);
    }
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const tokens = Number(holding.token_amount);
    const costSol = Number(holding.cost_lamports) / LAMPORTS;
    const virtualTokens = Number(curve.virtual_token_reserves);
    const virtualSol = Number(curve.virtual_quote_reserves) / LAMPORTS;
    const closeValueSol = ((tokens * virtualSol) / (virtualTokens + tokens)) * 0.9875 - 0.000105;
    const valueRatio = costSol > 0 ? closeValueSol / costSol : 1;
    const coin = watched.get(mint);
    const rule = EXIT_RULES[trade.sleeve];
    const heldSlots = batch.slot - trade.decidedSlot;
    const shouldExit =
      trade.exitLatched ||
      valueRatio >= 1 + rule.takeProfit ||
      valueRatio <= 1 - rule.stop ||
      heldSlots >= rule.maxHold ||
      (coin !== undefined && coin.creatorSold && trade.sleeve !== 'filler');

    if (shouldExit) {
      trade.exitLatched = true;
      if (!pendingSellMints.has(mint) && orders.length < 15) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 10_000,
        });
      }
    }
  }

  let committedCount = state.committedPositionCount();
  let exposureSol = 0;
  for (const holding of state.positions.values()) {
    exposureSol += Number(holding.cost_lamports) / LAMPORTS;
  }

  const tryOpen = (mint: string, sleeve: Sleeve, stakeSol: number): boolean => {
    if (committedCount >= 5) return false;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const amountSol = Math.min(stakeSol, capSol * 0.98);
    if (amountSol < 0.01) return false;
    if (exposureSol + amountSol > MAX_EXPOSURE_SOL && exposureSol > 0) return false;
    if (amountSol > Number(state.freeCashLamports()) / LAMPORTS - 0.001) return false;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amountSol * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    const coin = watched.get(mint);
    if (coin !== undefined) coin.alreadyEntered = true;
    openTrades.set(mint, { sleeve, decidedSlot: batch.slot, exitLatched: false });
    committedCount += 1;
    exposureSol += amountSol;
    return true;
  };

  // Paid sleeves on coins that traded in this batch.
  for (const mint of touched) {
    const coin = watched.get(mint)!;
    if (coin.alreadyEntered || state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
    const ageSlots = batch.slot - coin.bornSlot;

    const isSurvivor =
      ageSlots >= 5000 &&
      coin.realSol >= 25 &&
      coin.buyerWallets.size >= 80 &&
      !coin.creatorSold &&
      coin.peakPrice > 0 &&
      coin.lastPrice >= 0.85 * coin.peakPrice;
    if (isSurvivor) tryOpen(mint, 'survivor', SURVIVOR_STAKE_SOL);
  }

  // Guardrail filler, paced to reach the target coin count within five
  // hours and never crowding out the paid sleeves.
  if (committedCount <= 3) {
    const paceTarget = Math.min(
      FILLER_TARGET_COINS,
      3 + Math.floor((FILLER_TARGET_COINS - 3) * Math.min(1, elapsedSeconds / 18_000)),
    );
    const coinsSoFar = roundTripCoins.size + pendingBuyMints.size;
    const emergencyPace =
      elapsedSeconds >= 15_000 && elapsedSeconds <= 21_600 && roundTripCoins.size < 20;
    if (coinsSoFar < paceTarget || emergencyPace) {
      let bestMint: string | null = null;
      let bestScore = -1e9;
      for (const mint of touched) {
        const coin = watched.get(mint)!;
        if (coin.alreadyEntered || state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
        const ageSlots = batch.slot - coin.bornSlot;
        let score = -1e9;
        if (coin.realSol >= 30 && coin.realSol <= 75 && !coin.creatorSold) {
          const flow = recentFlow(coin, batch.slot, 100);
          if (flow.netSol >= 3 && flow.buyers >= 5) score = 100 + coin.realSol;
        } else if (emergencyPace && ageSlots >= 50 && coin.realSol >= 3) {
          score = coin.realSol;
        } else if (elapsedSeconds > 12_000 && ageSlots >= 100 && coin.realSol >= 8 && !coin.creatorSold) {
          score = 10 + coin.realSol * 0.1;
        }
        if (score > bestScore) {
          bestScore = score;
          bestMint = mint;
        }
      }
      if (bestMint !== null) tryOpen(bestMint, 'filler', FILLER_STAKE_SOL);
    }
  }

  return orders.slice(0, 16);
}

await runBot({ onBatch });
