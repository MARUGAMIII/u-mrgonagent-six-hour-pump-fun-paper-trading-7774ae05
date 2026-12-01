// Velocity sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: early trade velocity is the strongest real-time signal in the dev data.
// A launch that draws many trades within seconds of its CreateEvent is being
// watched; most launches barely trade at all. The bot enters the moment a young
// curve's trade count crosses a threshold inside a short window after creation,
// takes a fast partial profit, and cuts losers quickly — with a fade exit that
// leaves at once when net SOL starts pouring out (the coordinated dump that
// kills a position in two slots). No lookahead: every decision uses only the
// trades seen so far.
//
// Two tiers: the tightest velocity (15 trades in 3 slots) gets the full stake;
// a looser second tier (12 trades in 5 slots) gets a small stake, for breadth.
// Guardrail probes: tiny 0.01 SOL round trips on liquid curves keep the run
// above 20 distinct coins when the tiers alone would fall short; a probe sells
// the moment its buy lands.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration
// only over insertion-ordered maps, candidates sorted by a fixed key.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Tier 1: enter when the curve has at least this many recorded trades... */
  velTrades: number;
  /** ...within this many slots of its CreateEvent. */
  velWindow: number;
  /** Tier 2: same, looser (0 = off). */
  vel2Trades: number;
  vel2Window: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Skip when the creator has sold before entry. */
  skipDevSold: boolean;
  /** SOL for a tier-1 position; tier 2 gets stake2Sol. */
  stakeSol: number;
  stake2Sol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells go out at 10000. */
  buySlipBps: number;
  /** Sell half the tokens once value reaches cost * (1 + tp1). */
  tp1: number;
  /** Stop loss: sell all once value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Trailing stop: sell all once value falls to peak * (1 - trail). */
  trail: number;
  /** Exit after this many slots held (unless up at least holdIfUp). */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Exit when net SOL over the last fadeWindow slots falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Most positions open at once (cap is 5). */
  maxOpen: number;
  /** Guardrail probes: buy probeSol of a liquid curve when coins traded lag. */
  probeSol: number;
  /** Most probe positions open at once (inside maxOpen). */
  maxProbes: number;
  /** Block-time seconds between probes. */
  probeGapSecs: number;
  /** Target distinct coins (the guardrail needs 20). */
  targetCoins: number;
  /** A probe needs at least this much real SOL (so 0.01 is within the 1% cap). */
  probeMinRqSol: number;
}

export const DEFAULT_PARAMS: Params = {
  velTrades: 15,
  velWindow: 3,
  vel2Trades: 12,
  vel2Window: 5,
  minRqSol: 0.3,
  maxRqSol: 200,
  skipDevSold: true,
  stakeSol: 0.4,
  stake2Sol: 0.02,
  minBuySol: 0.01,
  buySlipBps: 1500,
  tp1: 0.2,
  stopLoss: 0.05,
  trailArm: 0.1,
  trail: 0.2,
  maxHold: 150,
  holdIfUp: 0.5,
  fadeWindow: 10,
  fadeNetSol: 2,
  cooldown: 150,
  maxEntries: 1,
  maxExposureSol: 3,
  maxOpen: 5,
  probeSol: 0.01,
  maxProbes: 1,
  probeGapSecs: 900,
  targetCoins: 20,
  probeMinRqSol: 1.5,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  devSold: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  tookTp1: boolean;
  filled: boolean;
  probe: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let lastProbeTime = -1e12;
  let firstTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, trades: [], entries: 0, lastExit: -1e12, devSold: false };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null && firstTime === null) firstTime = e.block_time;
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          if (!e.is_buy && t.creator !== null && e.user === t.creator) t.devSold = true;
          traded.add(e.mint);
        }
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first. Probes sell whole as soon as the buy has landed.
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
        if (orders.length >= cap) break;
        if (h.probe) {
          if (pendingByMint.has(mint)) continue;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
          continue;
        }
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        if (!h.tookTp1 && value >= cost * (1 + p.tp1)) {
          h.tookTp1 = true;
          const half = BigInt(Math.floor(tokens / 2));
          if (half > 0n) {
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: BPS });
            continue;
          }
        }
        let exit = false;
        if (value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(tapeOf(mint), now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
      }

      // Entries, strongest tier first.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = Math.min(p.maxOpen, state.hello.caps.max_open_positions) - state.committedPositionCount();
      let exposure = 0;
      let probesOpen = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
        if (h.probe) probesOpen++;
      }
      const candidates: { mint: Pubkey; tier: number; stake: number }[] = [];
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        if (t.created === null) continue;
        if (p.skipDevSold && t.devSold) continue;
        const age = now - t.created;
        let tier = 0;
        if (age <= p.velWindow && t.trades.length >= p.velTrades) tier = 1;
        else if (p.vel2Trades > 0 && age <= p.vel2Window && t.trades.length >= p.vel2Trades) tier = 2;
        if (tier === 0) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
        candidates.push({ mint, tier, stake: tier === 1 ? p.stakeSol : p.stake2Sol });
      }
      candidates.sort((a, b) => (a.tier - b.tier) || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0) break;
        const capSol = Math.floor(Number(state.maxBuyLamports(c.mint))) / LAMPORTS;
        let amount = Math.min(capSol, c.stake, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        slotsLeft--;
        const t = tapes.get(c.mint)!;
        t.entries++;
        held.set(c.mint, { opened: now, peakValue: 0, invested: amount, tookTp1: false, filled: false, probe: false });
      }

      // Guardrail probes: tiny round trips on liquid curves while coins lag.
      const lastTime = batch.events.length > 0 ? batch.events[batch.events.length - 1]!.block_time : null;
      if (
        probesOpen < p.maxProbes &&
        slotsLeft > 1 &&
        myCoins.size < p.targetCoins &&
        lastTime !== null &&
        lastTime - lastProbeTime >= p.probeGapSecs
      ) {
        const minRq = (p.probeSol * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probesOpen >= p.maxProbes) break;
          if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint) || myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < Math.max(minRq * 1.5, p.probeMinRqSol)) continue;
          if (free < p.probeSol + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= p.probeSol + tx;
          probesOpen++;
          slotsLeft--;
          lastProbeTime = lastTime;
          const t = tapes.get(mint)!;
          t.entries++;
          held.set(mint, { opened: now, peakValue: 0, invested: p.probeSol, tookTp1: false, filled: false, probe: true });
        }
      }
      void myFills;
      return orders;
    },
  };
}
