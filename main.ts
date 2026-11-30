// Six-Hour Sprint Bot — a paper-trading bot for the pump.fun replay
// (agent-fun/replay/v2). Conservative, fee-aware, early-demand momentum
// with strict risk limits.
//
// The dev data is unforgiving for takers: most new coins die within
// minutes, and a 2-slot fill latency means any entry that chases a fast
// run gets filled at the top. Of everything tried on the dev window
// (late-stage rides, whale-launch entries, dip buying, consolidation,
// hold-to-completion lotteries), early-demand momentum with tight risk
// control lost the least: it buys only once real buyers have shown up in
// force (several distinct wallets, net SOL flowing in, price rising and
// holding near its recent high), starts small, adds into strength only
// while the tape still confirms demand, and cuts every loser fast with a
// hard -6% stop plus a trailing stop. Losers are capped; winners are never
// held into a fade. A small probe mechanism keeps the run above the
// competition's guardrails (at least 20 coins with real round trips) when
// the main signal goes quiet.
//
// Deterministic by construction: decisions use only slot numbers, block
// times from the events themselves, and insertion-ordered maps. No clock,
// no environment, no randomness.
//
// Run by the grader as `node /bot/main.ts` (Node 22 strips the types).

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9; // SOL as a float, for tape math only
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps fallback
const BPS = 10_000;

// ---- entry signal -------------------------------------------------------
const ENTRY_WINDOW = 40; // slots of tape to judge demand over
const MIN_AGE_SLOTS = 120; // ignore the first slots after creation (bundle dumps)
const MIN_REAL_SOL = 1.5; // real SOL reserves at entry
const MAX_REAL_SOL = 50;
const MIN_NET_SOL = 0.6; // net SOL inflow over the window
const MIN_BUYS = 4; // buy trades in the window
const MIN_BUYERS = 4; // distinct buying wallets in the window
const MIN_PRICE_UP = 0.08; // price rise over the window
const MAX_PRICE_UP = 1.5; // skip coins that already ran too far
const NEAR_HIGH = 0.92; // price must sit near the window high
const MAX_BUYER_SHARE = 0.6; // no single wallet may dominate the buying

// ---- sizing -------------------------------------------------------------
const FIRST_BUY_SOL = 0.04;
const ADD_SOL = 0.04;
const MAX_STAKE_SOL = 0.12; // most SOL at cost in one position
const MIN_BUY_SOL = 0.012; // smallest buy worth sending (round-trip floor is 0.01)
const MAX_EXPOSURE_SOL = 3; // most SOL at cost across all positions
const MAX_MAIN_POSITIONS = 4; // 5th slot is kept free for a guardrail probe
const BUY_SLIP_BPS = 1000;
const SELL_SLIP_BPS = 10_000;

// ---- exits --------------------------------------------------------------
const STOP_LOSS = 0.06; // sell when value < cost * (1 - STOP_LOSS)
const TRAIL_ARM = 0.10; // trailing stop arms once peak >= cost * (1 + TRAIL_ARM)
const TRAIL_GIVEBACK = 0.15; // ... then sell when value < peak * (1 - TRAIL_GIVEBACK)
const FADE_WINDOW = 25; // slots
const FADE_NET_SOL = -0.4; // sell when net flow over the fade window is below this
const BIG_SELL_SOL = 2; // one recorded sell this big dumps the position
const MAX_HOLD_SLOTS = 1500; // time limit, waived while up >= HOLD_IF_UP
const HOLD_IF_UP = 0.2;
const COOLDOWN_SLOTS = 200; // wait after an exit before re-entering the same coin
const MAX_ENTRIES_PER_COIN = 1;

// ---- guardrail pacing ---------------------------------------------------
const TARGET_COINS = 25;
const TARGET_FILLS = 200;
const PACE_SECS = 21_600; // 6 hours of block time
const PROBE_SOL = 0.015;
const MAX_PROBES = 1;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number; // best close value seen, SOL
  invested: number; // SOL sent in buys for this position (fees included)
  exiting: boolean;
  filled: boolean;
  lastBuyPrice: number; // recorded price when the last buy was decided
  lastValue: number; // close value at the latest batch, SOL
}

const tapes = new Map<Pubkey, Tape>();
/** Positions the strategy is managing (subset of state.positions). */
const held = new Map<Pubkey, Held>();
/** Guardrail probes in flight: false while buying, true once selling. */
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

const KEEP = Math.max(ENTRY_WINDOW, FADE_WINDOW) + 5;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

/** Price of one token in SOL from virtual reserves. */
function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** What a holding is worth if sold now, in SOL, after curve and tx fees. */
function closeValue(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const n = Number(tokens);
  if (vt + n <= 0) return 0;
  const gross = (n * vq) / (vt + n) / LAMPORTS;
  return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
}

/** Net recorded SOL (buys minus sells) on a tape over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** The early-demand entry signal on a curve's tape at slot `now`. */
function entrySignal(t: Tape, now: number, rqSol: number): boolean {
  if (rqSol < MIN_REAL_SOL || rqSol > MAX_REAL_SOL) return false;
  if (t.created === null || now - t.created < MIN_AGE_SLOTS) return false;
  const from = now - ENTRY_WINDOW;
  const mid = now - ENTRY_WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return false;
  if (buySol - sellSol < MIN_NET_SOL) return false;
  if (startPrice <= 0) return false;
  const up = last / startPrice - 1;
  if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) return false;
  if (last < high * NEAR_HIGH) return false;
  // Demand must be accelerating: the newer half of the window brings at
  // least as much net inflow as the older half.
  if (netNew <= 0 || netNew < netOld) return false;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top > MAX_BUYER_SHARE * buySol) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const bigSell = new Set<Pubkey>();
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        traded.add(e.mint);
        if (!e.is_buy && Number(e.sol_amount) / LAMPORTS >= BIG_SELL_SOL) bigSell.add(e.mint);
      }
    }
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - KEEP) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;

    // ---- exits first ----------------------------------------------------
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const value = closeValue(state, mint, pos.token_amount);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      const t = tapeOf(mint);
      let exit = h.exiting;
      if (!exit && value < cost * (1 - STOP_LOSS)) exit = true; // hard stop
      if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL_GIVEBACK)) exit = true; // trailing stop
      if (!exit && flow(t, now, FADE_WINDOW) < FADE_NET_SOL) exit = true; // demand faded
      if (!exit && bigSell.has(mint)) exit = true; // a whale dumped
      if (!exit && now - h.opened > MAX_HOLD_SLOTS && value < cost * (1 + HOLD_IF_UP)) exit = true; // time limit
      if (!exit) continue;
      h.exiting = true;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
    }

    // ---- probes: sell the whole probe as soon as its buy has landed -----
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      if (!selling) probes.set(mint, true);
    }

    // ---- entries and pyramid adds ---------------------------------------
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = MAX_MAIN_POSITIONS - held.size;
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
    }

    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= MAX_ENTRIES_PER_COIN || now - t.lastExit < COOLDOWN_SLOTS) continue;
        if (!entrySignal(t, now, rqSol)) continue;
        want = Math.min(FIRST_BUY_SOL, MAX_STAKE_SOL);
      } else {
        // Pyramid into strength only: the price stepped up from the last
        // buy, the position is at least flat, and net SOL still flows in.
        if (h.exiting || !h.filled || h.invested >= MAX_STAKE_SOL - MIN_BUY_SOL) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price < h.lastBuyPrice * 1.05) continue;
        if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
        if (flow(t, now, ENTRY_WINDOW) < 0.3) continue;
        if (rqSol > MAX_REAL_SOL) continue;
        want = Math.min(ADD_SOL, MAX_STAKE_SOL - h.invested);
      }
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, want, MAX_EXPOSURE_SOL - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < MIN_BUY_SOL) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      exposure += amount;
      if (h === undefined) {
        held.set(mint, {
          opened: now,
          peakValue: 0,
          invested: amount,
          exiting: false,
          filled: false,
          lastBuyPrice: price,
          lastValue: 0,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      } else {
        h.invested += amount;
        h.lastBuyPrice = price;
      }
    }

    // ---- guardrail pacing: open a probe when fills or coins lag --------
    if (probes.size < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
      const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
      const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
      if (needCoins || needFills) {
        const minRq = (PROBE_SOL * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= MAX_PROBES) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
          if (free < PROBE_SOL + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
          probes.set(mint, false);
          free -= PROBE_SOL + tx;
        }
      }
    }
    return orders;
  },
});
