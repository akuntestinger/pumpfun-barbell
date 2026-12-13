// Barbell probe+runner strategy for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Why a barbell: this sprint pays only the top 8 of a field of roughly a
// thousand entries, ranked by raw net PnL after fees. A single conservative
// sniper tier caps its own upside (small stakes, +10% take-profit, 5-slot
// holds) so tightly that it cannot reach the paid tail even when it finishes
// net-positive. So the bot splits every entry decision into two tiers by
// reserve size and buyer flow, and the tier is fixed per position at entry:
//
//   Tier "probe"  — cheap insurance for the guardrail bar (>= 20 coins with a
//                   >= 0.01 SOL round trip, max drawdown <= 50%). Small
//                   rug-filtered launches (real reserve 1.2-5 SOL), stake
//                   target 0.02 SOL, fast exits. Probing stops once 90
//                   counted round trips are banked, so the bar is secured
//                   with margin and no more probe fees are spent.
//   Tier "runner" — the right-tail engine. Only strong launches whose real
//                   reserve (>= 5 SOL) lets the 1%-of-reserve order cap
//                   admit a meaningful stake (target 0.35 SOL): multi-wallet
//                   demand still flowing, price already up +2..+40% but not
//                   parabolic, creator has skin in the game, little
//                   distribution yet. No fixed take-profit: a -15% stop cuts
//                   failures, a trailing stop (arm +25%, trail 18%) lets a
//                   winner run to +50..200%, max hold 3000 slots (~10.7 min at the dev kit's ~4.67 slots/s).
//
// Risk brakes (new vs a plain sniper): at most 2 runners open at once, no new
// runner once realized runner PnL is <= -1.2 SOL, and no new runner while
// the running drawdown from peak equity is >= 25% (half the 50% cap).
// Planned worst case is therefore ~1.2-1.5 SOL of runner losses plus a few
// hundredths of probe fees — a deliberate variance purchase for the top-8
// payout shape, not a claim of positive median edge: most runs still finish
// slightly negative, and one +100% runner pays for ~6 full stop-outs.
//
// Deterministic: a pure function of the batches fed in. No clock, no
// randomness, no I/O; iteration only over insertion-ordered maps.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from "./vendor/agentfun-bot.ts";

/** Curve fees per leg (protocol + creator), bps — used to mark sell value. */
const FEE_BPS = 125n;
/** A round trip counts toward the bar when its buys paid at least this. */
const COUNTED_MIN_LAMPORTS = 10_000_000n; // 0.01 SOL

export type Tier = "probe" | "runner";

export interface TierParams {
  /** Age window (slots since create) in which an entry may be decided. */
  maxAge: number;
  /** Stake target per coin, lamports (the 1%-of-reserve cap may bind below it). */
  stakeLamports: bigint;
  /** Real SOL reserve window at decision time, lamports. */
  minRealSol: bigint;
  maxRealSol: bigint;
  /** Distinct non-creator buyers seen before entry: window. */
  minBuyers: number;
  maxBuyers: number;
  /** Distinct non-creator buyers in the last flowWindow slots, at least. */
  minRecentBuyers: number;
  flowWindow: number;
  /** Creator's own create-slot buys, lamports window. */
  minDevBuy: bigint;
  maxDevBuy: bigint;
  /** Price now over create price, bps window. */
  minRunupBps: bigint;
  maxRunupBps: bigint;
  /** Lamports sold by others / lamports bought, bps, at most. */
  maxSellRatioBps: bigint;
  minTrades: number;
  /** Refuse a buy whose price jumps more than this during the latency. */
  buySlippageBps: number;
  /** Exit at this gain over cost, bps (huge = no fixed take-profit). */
  tpBps: bigint;
  /** Exit at this loss under cost, bps. */
  slBps: bigint;
  /** Trailing stop: once up trailArmBps, exit on a trailBps fall from peak value. */
  trailArmBps: bigint;
  trailBps: bigint;
  /** Exit after holding this many slots. */
  maxHold: number;
}

export const PROBE: TierParams = {
  maxAge: 3,
  stakeLamports: 20_000_000n, // 0.02 SOL target; cap binds to ~0.012 at 1.2 SOL reserve
  minRealSol: 1_200_000_000n, // 1.2 SOL: every fill pays >= ~0.012 SOL, so it counts
  maxRealSol: 4_999_999_999n, // below the runner floor: runner territory is never probed
  minBuyers: 0,
  maxBuyers: 5, // a launch bundled by many wallets is a dump in waiting
  minRecentBuyers: 1,
  flowWindow: 10,
  minDevBuy: 0n,
  maxDevBuy: 2_500_000_000n,
  minRunupBps: 0n,
  maxRunupBps: 12_000n, // do not chase what is already +20%
  maxSellRatioBps: 10_000n,
  minTrades: 2,
  buySlippageBps: 150,
  tpBps: 1_500n,
  slBps: 500n,
  trailArmBps: 1_000_000n, // trailing off for probes
  trailBps: 1_000n,
  maxHold: 8,
};

export const RUNNER: TierParams = {
  maxAge: 6, // a strong launch needs a few slots to build >= 5 SOL of reserve
  stakeLamports: 350_000_000n, // 0.35 SOL target (needs ~35 SOL reserve to fully fill)
  minRealSol: 5_000_000_000n, // loosened 8 -> 5 SOL: at 8 the runner never fired on dev (gate: loosen one axis)
  maxRealSol: 60_000_000_000n,
  minBuyers: 3, // real multi-wallet demand, not a quiet bundle
  maxBuyers: 12,
  minRecentBuyers: 3, // flow still alive at entry
  flowWindow: 10,
  minDevBuy: 50_000_000n, // creator has skin: 0.05..1.5 SOL
  maxDevBuy: 1_500_000_000n,
  minRunupBps: 10_200n, // already proven up +2% ...
  maxRunupBps: 14_000n, // ... but not yet parabolic (+40%)
  maxSellRatioBps: 3_000n, // others' sells <= 30% of buys: not distributing yet
  minTrades: 3,
  buySlippageBps: 300, // runners move fast; refuse only a >3% jump in latency
  tpBps: 100_000n, // no fixed take-profit: never cap the tail
  slBps: 1_500n, // -15%
  trailArmBps: 2_500n, // after +25% ...
  trailBps: 1_800n, // ... exit on an 18% fall from the peak value
  maxHold: 3_000, // dev kit: ~4.67 slots/s, so 3000 slots ~= 10.7 min (240 would be ~51 s)
};

export interface BarbellParams {
  probe: TierParams;
  runner: TierParams;
  /** Stop opening probes once this many counted round trips are banked. */
  probeStopAfterCounted: number;
  /** At most this many runner positions (held + pending) at once. */
  maxConcurrentRunners: number;
  /** No new runner once realized runner PnL falls to this (lamports, negative). */
  runnerRealizedFloorLamports: bigint;
  /** No new runner while drawdown from peak equity is at least this, bps. */
  runnerDrawdownBrakeBps: bigint;
}

export const DEFAULT_PARAMS: BarbellParams = {
  probe: PROBE,
  runner: RUNNER,
  probeStopAfterCounted: 90, // dev gate is >=80 counted/24h; final 6h expects ~25, so this never binds there
  maxConcurrentRunners: 2,
  runnerRealizedFloorLamports: -1_200_000_000n, // -1.2 SOL
  runnerDrawdownBrakeBps: 2_500n, // 25%, half the 50% guardrail cap
};

interface Tick {
  slot: number;
  isBuy: boolean;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time virtual reserves: run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  recent: Tick[];
  /** Tier decided at entry; null while never bought. */
  tier: Tier | null;
  /** Buy already sent (filled, pending, or resolved): never buy twice. */
  entrySent: boolean;
  /** Exit sent or coin finished: never trade again. */
  done: boolean;
  complete: boolean;
}

interface Held {
  tier: Tier;
  openedSlot: number;
  /** Tx fees paid on this position so far (buy leg; sell leg estimated). */
  txPaid: bigint;
  /** Best marked sell value seen (net of the sell tx fee). */
  best: bigint;
  devSoldAtOpen: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: BarbellParams = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell order in flight. */
  const selling = new Set<Pubkey>();
  /** Mints whose buy fill paid >= 0.01 SOL (counted once their sell fills). */
  const countedBuy = new Set<Pubkey>();
  const countedDone = new Set<Pubkey>();
  /** Realized PnL of closed runner positions, lamports (fees included). */
  let runnerRealized = 0n;
  /** Cost basis (buy quote + buy tx fee) of each open runner, for realized PnL. */
  const runnerCost = new Map<Pubkey, bigint>();
  /** Peak marked equity, for the drawdown brake. */
  let peakEquity: bigint | null = null;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          devSold: false,
          recent: [],
          tier: null,
          entrySent: false,
          done: false,
          complete: false,
        });
      } else if (e.event === "TradeEvent") {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Distinct non-creator buyers in the last `window` slots. */
  function recentBuyers(c: Coin, slot: number, window: number): number {
    const from = slot - window;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) if (t.isBuy && t.user !== c.creator) buyers.add(t.user);
    return buyers.size;
  }

  function hasPending(state: BotState, mint: Pubkey, side: "buy" | "sell"): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === side) return true;
    return false;
  }

  /** Does this coin pass tier `t`'s entry filters right now? */
  function qualifies(state: BotState, c: Coin, t: TierParams): boolean {
    const age = state.slot - c.createSlot;
    if (age < 0 || age > t.maxAge) return false;
    if (c.devSold || c.complete || c.done) return false;
    const curve = state.curves.get(c.mint);
    if (curve === undefined || curve.complete) return false;
    const rq = curve.real_quote_reserves;
    if (rq < t.minRealSol || rq > t.maxRealSol) return false;
    if (c.devBuy < t.minDevBuy || c.devBuy > t.maxDevBuy) return false;
    if (c.trades < t.minTrades) return false;
    if (c.buyers.size < t.minBuyers || c.buyers.size > t.maxBuyers) return false;
    if (c.bought > 0n && c.soldByOthers * BPS > c.bought * t.maxSellRatioBps) return false;
    if (c.vq0 <= 0n || c.vt0 <= 0n) return false;
    const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
    if (runup < t.minRunupBps || runup > t.maxRunupBps) return false;
    if (recentBuyers(c, state.slot, t.flowWindow) < t.minRecentBuyers) return false;
    return true;
  }

  /** Marked equity: cash, minus pending commitments, plus position values. */
  function equity(state: BotState, tx: bigint): bigint {
    let eq = state.cash;
    for (const p of state.pending.values()) {
      eq -= tx;
      if (p.order.side === "buy") eq -= BigInt(p.order.quote_lamports);
    }
    for (const [mint, pos] of state.positions) {
      const cv = state.curves.get(mint);
      if (cv === undefined) {
        eq += pos.cost_lamports;
      } else {
        eq += sellValue(pos.token_amount, cv.virtual_quote_reserves, cv.virtual_token_reserves) - tx;
      }
    }
    return eq;
  }

  function runnerBraked(state: BotState, tx: bigint): boolean {
    if (runnerRealized <= P.runnerRealizedFloorLamports) return true;
    const eq = equity(state, tx);
    if (peakEquity === null || eq > peakEquity) peakEquity = eq;
    if (peakEquity > 0n && (peakEquity - eq) * BPS >= peakEquity * P.runnerDrawdownBrakeBps) return true;
    return false;
  }

  function openRunners(state: BotState): number {
    let n = 0;
    for (const h of held.values()) if (h.tier === "runner") n += 1;
    for (const p of state.pending.values()) {
      if (p.order.side === "buy" && coins.get(p.order.mint)?.tier === "runner" && !held.has(p.order.mint)) n += 1;
    }
    return n;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Fold fills into tier bookkeeping: counted round trips, runner PnL.
      for (const f of batch.fills) {
        const c = coins.get(f.mint);
        if (f.side === "buy" && f.status === "filled") {
          if (BigInt(f.quote_lamports) >= COUNTED_MIN_LAMPORTS) countedBuy.add(f.mint);
          if (c?.tier === "runner") runnerCost.set(f.mint, BigInt(f.quote_lamports) + BigInt(f.tx_fee_lamports));
          if (!held.has(f.mint)) {
            held.set(f.mint, {
              tier: c?.tier ?? "probe",
              openedSlot: f.slot,
              txPaid: BigInt(f.tx_fee_lamports),
              best: 0n,
              devSoldAtOpen: c?.devSold ?? false,
            });
          }
        } else if (f.side === "buy" && f.status === "failed") {
          // Tx fee paid, nothing traded: a realized runner loss, coin is done.
          if (c?.tier === "runner") runnerRealized -= BigInt(f.tx_fee_lamports);
          if (c !== undefined) c.done = true;
        } else if (f.side === "buy" && f.status === "rejected") {
          if (c !== undefined) c.done = true;
        } else if (f.side === "sell" && f.status === "filled") {
          if (countedBuy.has(f.mint)) countedDone.add(f.mint);
          const cost = runnerCost.get(f.mint);
          if (cost !== undefined) {
            runnerRealized += BigInt(f.quote_lamports) - BigInt(f.tx_fee_lamports) - cost;
            runnerCost.delete(f.mint);
          }
          held.delete(f.mint);
          selling.delete(f.mint);
          if (c !== undefined) c.done = true;
        } else if (f.side === "sell" && f.status !== "filled") {
          // Sell failed/rejected: allow a retry on a later batch.
          selling.delete(f.mint);
          const cost = runnerCost.get(f.mint);
          if (cost !== undefined && f.status === "failed") {
            runnerRealized -= BigInt(f.tx_fee_lamports);
          }
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, "sell")) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, "buy")) {
          held.delete(mint);
        }
      }

      // Exits first, under the rules of the tier that opened the position.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = {
            tier: c?.tier ?? "probe",
            openedSlot: state.slot,
            txPaid: tx,
            best: 0n,
            devSoldAtOpen: c?.devSold ?? false,
          };
          held.set(mint, h);
        }
        const t = h.tier === "runner" ? P.runner : P.probe;
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + t.tpBps)) exit = true;
          if (value * BPS <= basis * (BPS - t.slBps)) exit = true;
          if (
            h.best * BPS >= basis * (BPS + t.trailArmBps) &&
            value * BPS <= h.best * (BPS - t.trailBps)
          ) {
            exit = true;
          }
        }
        if (state.slot - h.openedSlot >= t.maxHold) exit = true;
        if (c !== undefined && c.devSold && !h.devSoldAtOpen) exit = true; // creator sells: thesis dead, both tiers
        if (!exit) continue;
        orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries. Runner first: a coin in runner reserve territory is never
      // probed (probe maxRealSol is the runner floor), so a strong launch
      // cannot be pre-empted by a 0.02 SOL probe before it qualifies.
      const braked = runnerBraked(state, tx);
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      let runners = openRunners(state);
      const probing = countedDone.size < P.probeStopAfterCounted;

      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete || c.entrySent) continue;
        if (open >= state.hello.caps.max_open_positions) break;

        let tier: Tier | null = null;
        if (!braked && runners < P.maxConcurrentRunners && qualifies(state, c, P.runner)) {
          tier = "runner";
        } else if (probing && qualifies(state, c, P.probe)) {
          tier = "probe";
        }
        if (tier === null) continue;

        const t = tier === "runner" ? P.runner : P.probe;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = t.stakeLamports < maxBuy ? t.stakeLamports : maxBuy;
        // A probe that cannot pay the counted minimum is wasted fees; a
        // runner below the counted minimum is not a runner at all.
        if (amount < COUNTED_MIN_LAMPORTS) continue;
        if (free < amount + tx * 2n) continue; // keep the sell leg's tx fee in hand

        orders.push({ side: "buy", mint: c.mint, quote_lamports: amount, max_slippage_bps: t.buySlippageBps });
        c.tier = tier;
        c.entrySent = true;
        free -= amount + tx;
        open += 1;
        if (tier === "runner") runners += 1;
      }

      // Prune coins that can no longer be entered or held, so iteration
      // stays bounded over a long replay. Held/pending coins are kept for
      // their dev-sell and exit bookkeeping.
      for (const [mint, c] of coins) {
        if (held.has(mint) || selling.has(mint) || hasPending(state, mint, "buy")) continue;
        if (c.done || state.slot - c.createSlot > P.runner.maxAge) coins.delete(mint);
      }

      return orders;
    },
  };
}
