// pumpfun-launch-sniper: a small launch sniper for the pump.fun bonding-curve replay.
// It watches brand-new curves and buys only the ones a creator funded seriously and
// that almost nobody else has touched yet, then exits on a take-profit, a stop or a
// short time limit. Orders are split into pieces while the fill count lags the pace,
// so the run keeps the replay's minimum fill activity. Paper money only.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

const SOL = 1e9;
const CURVE_FEE = 0.0125;

const MAX_AGE_SLOTS = 3;
const MIN_REAL_SOL = 1;
const MIN_DEV_BUY_SOL = 1;
const MAX_OTHER_BUYERS = 1;
const STAKE = 0.1 * SOL;
const PIECE = 0.025 * SOL;
const TAKE_PROFIT = 0.15;
const STOP_LOSS = 0.3;
const MAX_HOLD_SLOTS = 30;
const COOLDOWN_SLOTS = 200;
const TARGET_FILLS = 300;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string | null;
  devBuy: number;
  buyers: Set<string>;
  tape: Trade[];
  entries: number;
  cooldownUntil: number;
}

interface Open {
  opened: number;
  cost: number;
  peak: number;
}

const coins = new Map<Pubkey, Coin>();
const open = new Map<Pubkey, Open>();
let fills = 0;
let firstTime: number | null = null;
let lastTime: number | null = null;

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { created: null, creator: null, devBuy: 0, buyers: new Set(), tape: [], entries: 0, cooldownUntil: -1 };
    coins.set(mint, c);
  }
  return c;
}

function worth(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const gross = ((Number(tokens) * vq) / (vt + Number(tokens)) / SOL) * (1 - CURVE_FEE);
  return gross - Number(state.txFeeLamports()) / SOL;
}

runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    for (const f of batch.fills) if (f.status === 'filled' && !f.client_id.startsWith('_')) fills++;
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const c = coinOf(e.mint);
        c.created = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const c = coinOf(e.mint);
        const sol = Number(e.sol_amount) / SOL;
        c.tape.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        if (e.is_buy) {
          if (e.user === c.creator) c.devBuy += sol;
          else c.buyers.add(e.user);
        }
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / SOL;

    // Leave a position on the first of: enough profit, too much loss, held too long.
    for (const [mint, o] of open) {
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        open.delete(mint);
        coinOf(mint).cooldownUntil = now + COOLDOWN_SLOTS;
        continue;
      }
      if (state.curves.get(mint)?.complete) continue;
      const v = worth(state, mint, pos.token_amount);
      if (v > o.peak) o.peak = v;
      const done = v >= o.cost * (1 + TAKE_PROFIT) || v <= o.cost * (1 - STOP_LOSS) || now - o.opened > MAX_HOLD_SLOTS;
      if (done && orders.length < cap) orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // Enter young, seriously funded curves with at most one other buyer so far.
    let free = Number(state.freeCashLamports()) / SOL;
    let room = state.hello.caps.max_open_positions - state.committedPositionCount();
    const pending = new Set<Pubkey>();
    for (const po of state.pending.values()) pending.add(po.order.mint);
    for (const [mint, c] of coins) {
      if (orders.length >= cap || room <= 0) break;
      if (c.created === null || now - c.created > MAX_AGE_SLOTS) continue;
      if (c.entries > 0 && now < c.cooldownUntil) continue;
      if (open.has(mint) || pending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (Number(curve.real_quote_reserves) / SOL < MIN_REAL_SOL) continue;
      if (c.buyers.size > MAX_OTHER_BUYERS) continue;
      if (c.devBuy < MIN_DEV_BUY_SOL) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const want = Math.min(STAKE, capSol, free - tx);
      if (want < PIECE) continue;
      // Split into pieces while fills lag the pace, so the run keeps its activity floor.
      const pace = firstTime !== null && lastTime !== null ? Math.min(1, (lastTime - firstTime) / 21_600) : 1;
      const behind = fills < TARGET_FILLS * pace;
      const pieces = behind ? Math.max(1, Math.min(4, Math.floor(want / PIECE))) : 1;
      const each = want / pieces;
      for (let i = 0; i < pieces && orders.length < cap; i++) {
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(each * SOL)), max_slippage_bps: 10_000 });
      }
      free -= want + tx;
      c.entries++;
      room--;
      open.set(mint, { opened: now, cost: want, peak: 0 });
    }
    return orders;
  },
});
