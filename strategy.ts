// Launch-credit momentum with confirmed-winner adds, for the pump.fun bonding-curve
// replay (agent-fun/replay/v2). The final window is an unseen 6 hours, so this bot is
// built for robustness rather than for squeezing one dev window: tiny first buys, size
// only added geometrically into positions that are already well up, a partial
// take-profit that banks half a runner while the rest trails, tight buy slippage (a
// rejected buy costs nothing; a chased fill does), and a drawdown brake that shrinks
// or halts new risk after losses.
//
// Entry idea, from dev-window forward-return analysis: the right tail lives in the
// first few slots after creation, and only on clean launches — a small creator buy
// (a big dev buy predicts a dump), almost no sell pressure yet, and real net inflow
// already in the curve. On top of that, an adaptive wallet-credit gate: a wallet or
// creator whose early buy reached a 20 SOL real reserve earlier in this same window
// is credited, and a launch is only bought when a credited wallet touched it early.
// Candidates in the same batch are ranked by inflow strength and credit so the
// position slots go to the strongest tapes.
//
// Guardrails: at least 20 distinct mints need a >= 0.01 SOL round trip. Main entries
// usually cover that, but a pacing probe (tiny buy on a liquid curve, sold as soon as it
// lands) tops the distinct count up on a 6-hour pace if main entries lag. One position
// slot is reserved for probes; main positions are capped at four.
//
// Deterministic: no clock, no randomness, no environment. Iteration is over
// insertion-ordered maps fed by the batch stream, and candidate ranking breaks ties by
// mint string so the two grader executions agree byte for byte.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number; // entry tape window, slots
  minNetSol: number; // net buy SOL over the window
  minNetFracRq: number; // ...and at least this fraction of real reserve
  minBuys: number;
  minBuyers: number;
  maxSellShare: number; // sell SOL / buy SOL over the window
  minPriceUp: number; // price change over the window
  maxPriceUp: number;
  accel: number; // newer-half net >= accel * older-half net
  nearHigh: number; // price >= nearHigh * window high
  maxBuyerShare: number; // largest buyer / buy SOL
  longWindow: number; // longer lookback for the not-a-bounce filter
  longNear: number; // price >= longNear * long-window high (0 = off)
  minRqSol: number;
  maxRqSol: number;
  minAge: number; // slots since CreateEvent
  maxAge: number; // oldest age for a first entry (0 = no cap)
  addIfUp: number; // add only if value >= cost * (1 + addIfUp)
  creatorSellExitSol: number; // exit if creator sells >= this in one batch (0 = off)
  maxDevBuySol: number; // creator's own early buys must be at most this (big dev buy = dump risk)
  maxBuyersTotal: number; // distinct buyers since create at most this (0 = off; bundled launches dump)
  maxSellShareTotal: number; // sell/buy SOL since create at most this
  addFrac: number; // add size at least invested * addFrac (geometric winner adds)
  walletGate: number; // 1 = entry needs an early buyer (or creator) credited with a prior winner
  walletSizeScale: number; // initial size multiplier per credit (capped at 3 credits)
  initialSol: number; // first buy
  addSol: number; // each winner add
  stakeSol: number; // max total sent into one position
  addStep: number; // add only if price >= last add price * (1 + addStep)
  addFlowSol: number; // add only if net flow over window >= this
  maxExposureSol: number; // total cost across positions
  maxMain: number;
  buySlipBps: number; // tight: a rejected buy costs nothing, a chased fill does
  stopLoss: number; // exit if close value < cost * (1 - stopLoss)
  trailArm: number; // trailing stop arms at peak >= cost * (1 + trailArm)
  trail: number; // exit if value < peak * (1 - trail)
  takeProfit: number; // sell half at value >= cost * takeProfit (0 = off)
  fadeWindow: number;
  fadeNetSol: number; // exit if net flow over fadeWindow < -fadeNetSol
  bigSellSol: number; // exit on one recorded sell >= this while off the peak
  maxHold: number; // slots; exit unless well up
  hardHold: number; // slots; exit regardless (unless near completion)
  cooldown: number; // slots after an exit before re-entry
  maxEntries: number; // per mint
  brakeDd: number; // equity drawdown from peak that halves new size
  haltDd: number; // equity drawdown from peak that halts new main entries
  probeSol: number;
  targetDistinct: number;
  paceSecs: number; // seconds over which targetDistinct is paced
}

// Chosen on the dev window by 6-hour slice robustness (median/worst slice), not peak
// dev PnL: launch-age entries only, tiny first buys, geometric adds into confirmed
// winners, tight buy slippage (a rejected buy is free), and the wallet-credit gate.
export const DEFAULT_PARAMS: Params = {
  window: 10,
  minNetSol: 0.6,
  minNetFracRq: 0,
  minBuys: 2,
  minBuyers: 2,
  maxSellShare: 0.15,
  minPriceUp: 0,
  maxPriceUp: 5,
  accel: 0,
  nearHigh: 0.85,
  maxBuyerShare: 0.85,
  longWindow: 240,
  longNear: 0,
  minRqSol: 2,
  maxRqSol: 40,
  minAge: 0,
  maxAge: 6,
  addIfUp: 0.6,
  creatorSellExitSol: 0.3,
  maxDevBuySol: 0.15,
  maxBuyersTotal: 12,
  maxSellShareTotal: 0.06,
  addFrac: 1.5,
  walletGate: 2,
  walletSizeScale: 0,
  initialSol: 0.02,
  addSol: 0.2,
  stakeSol: 4,
  addStep: 0.15,
  addFlowSol: 0,
  maxExposureSol: 6.5,
  maxMain: 4,
  buySlipBps: 300,
  stopLoss: 0.22,
  trailArm: 0.25,
  trail: 0.32,
  takeProfit: 3,
  fadeWindow: 15,
  fadeNetSol: 0.8,
  bigSellSol: 2.5,
  maxHold: 500,
  hardHold: 3000,
  cooldown: 200,
  maxEntries: 1,
  brakeDd: 0.08,
  haltDd: 0.16,
  probeSol: 0.012,
  targetDistinct: 26,
  paceSecs: 19800,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 + 30 bps fallback, as a share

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
  creatorSold: boolean;
  devBuySol: number;
  buyersTotal: Set<string>;
  buySolTotal: number;
  sellSolTotal: number;
  earlyBuyers: Set<string>;
  credited: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  invested: number; // SOL sent in buys (fees included)
  peakValue: number;
  lastValue: number;
  lastAddPrice: number;
  lastAddSlot: number;
  filled: boolean;
  exiting: boolean;
  banked: boolean; // partial take-profit already taken
}

interface Signal {
  ok: boolean;
  score: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>(); // mint -> sell already sent
  const boughtMints = new Set<Pubkey>(); // filled buys >= 0.01 SOL
  const roundTrips = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 10;
  // Adaptive wallet credit: a wallet (or creator) whose early buy reached a 20 SOL
  // real reserve earlier in this same window is credited; later launches they touch
  // early are more likely to be supported runners than random launches.
  const walletCredits = new Map<string, number>();
  const creditOf = (t: Tape): number => {
    let best = t.creator !== null ? walletCredits.get(t.creator) ?? 0 : 0;
    for (const w of t.earlyBuyers) best = Math.max(best, walletCredits.get(w) ?? 0);
    return best;
  };
  const keep = Math.max(p.window, p.longWindow, p.fadeWindow) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null, creator: null, creatorSold: false, devBuySol: 0,
        buyersTotal: new Set(), buySolTotal: 0, sellSolTotal: 0,
        earlyBuyers: new Set(), credited: false,
        trades: [], entries: 0, lastExit: -1e12,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const signal = (t: Tape, now: number, rqSol: number): Signal => {
    const no: Signal = { ok: false, score: 0 };
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return no;
    if (t.created === null || now - t.created < p.minAge) return no;
    if (p.maxAge > 0 && now - t.created > p.maxAge) return no;
    if (t.creatorSold) return no;
    if (t.devBuySol > p.maxDevBuySol) return no;
    if (p.maxBuyersTotal > 0 && t.buyersTotal.size > p.maxBuyersTotal) return no;
    if (t.buySolTotal > 0 && t.sellSolTotal > p.maxSellShareTotal * t.buySolTotal) return no;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let longHigh = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot > now - p.longWindow && tr.price > longHigh) longHigh = tr.price;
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
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return no;
    const net = buySol - sellSol;
    if (net < Math.max(p.minNetSol, p.minNetFracRq * rqSol)) return no;
    if (buySol <= 0 || sellSol > p.maxSellShare * buySol) return no;
    if (startPrice <= 0 || last <= 0) return no;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return no;
    if (last < high * p.nearHigh) return no;
    if (p.longNear > 0 && longHigh > 0 && last < longHigh * p.longNear) return no;
    if (netNew <= 0 || netNew < p.accel * netOld) return no;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return no;
    // Rank by inflow relative to curve size, breadth, and freshness of the push.
    const score = (net / Math.sqrt(rqSol + 1)) * (0.7 + 0.1 * Math.min(byUser.size, 8)) + 0.25 * netNew;
    return { ok: true, score };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const bigSell = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) boughtMints.add(f.mint);
        if (f.side === 'sell' && boughtMints.has(f.mint)) roundTrips.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t0 = tapeOf(e.mint);
          t0.created = e.slot;
          t0.creator = e.creator;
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
          traded.add(e.mint);
          if (t.created !== null && e.slot - t.created <= 300) {
            if (e.is_buy) {
              t.buySolTotal += sol;
              if (t.buyersTotal.size <= 64) t.buyersTotal.add(e.user);
              if (e.slot - t.created <= 15 && t.earlyBuyers.size <= 64) t.earlyBuyers.add(e.user);
              if (t.creator !== null && e.user === t.creator) t.devBuySol += sol;
            } else t.sellSolTotal += sol;
          }
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
          if (!e.is_buy && t.creator !== null && e.user === t.creator) {
            t.creatorSold = true;
            if (p.creatorSellExitSol > 0 && sol >= p.creatorSellExitSol) bigSell.add(e.mint);
          }
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        if (!t.credited) {
          const curve = state.curves.get(mint);
          if (curve !== undefined && Number(curve.real_quote_reserves) / LAMPORTS >= 20) {
            t.credited = true;
            for (const w of t.earlyBuyers) walletCredits.set(w, (walletCredits.get(w) ?? 0) + 1);
            if (t.creator !== null) walletCredits.set(t.creator, (walletCredits.get(t.creator) ?? 0) + 1);
          }
        }
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const rec = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') rec.buy = true;
        else rec.sell = true;
        pendingByMint.set(po.order.mint, rec);
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      let free = Number(state.freeCashLamports()) / LAMPORTS;

      // Value every held position at its latest reserves; track equity for the brake.
      let equity = Number(state.cash) / LAMPORTS;
      const values = new Map<Pubkey, { value: number; cost: number; rqSol: number; price: number }>();
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) continue;
        const tokens = Number(pos.token_amount);
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        values.set(mint, {
          value,
          cost,
          rqSol: Number(curve.real_quote_reserves) / LAMPORTS,
          price: vq / vt,
        });
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        equity += Math.max(value, 0);
      }
      if (equity > peakEquity) peakEquity = equity;
      const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      const sizeScale = dd >= p.haltDd ? 0 : dd >= p.brakeDd ? 0.5 : 1;

      // Exits first, then partial take-profits.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries = Math.max(0, t.entries - 1);
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const v = values.get(mint);
        if (v === undefined) continue;
        const pend = pendingByMint.get(mint);
        if (pend?.sell) continue;
        const nearComplete = v.rqSol >= 78;
        let exit = h.exiting;
        if (!exit && v.value < v.cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= v.cost * (1 + p.trailArm) && v.value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && !nearComplete && flow(tapeOf(mint), now, p.fadeWindow) < -p.fadeNetSol && v.value < v.cost * 1.25) exit = true;
        if (!exit && bigSell.has(mint) && v.value < h.peakValue * 0.93) exit = true;
        if (!exit && !nearComplete && now - h.opened > p.maxHold && v.value < v.cost * 1.3) exit = true;
        if (!exit && !nearComplete && now - h.opened > p.hardHold) exit = true;
        if (exit) {
          h.exiting = true;
          if (orders.length >= orderCap) break;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          continue;
        }
        // Bank half a runner; the remainder keeps trailing with a fresh peak.
        if (
          p.takeProfit > 0 &&
          !h.banked &&
          !pend?.buy &&
          v.value >= v.cost * p.takeProfit &&
          orders.length < orderCap
        ) {
          const half = pos.token_amount / 2n;
          if (half > 0n) {
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
            h.banked = true;
            h.peakValue = v.value / 2;
            h.invested = h.invested / 2;
          }
        }
      }

      // Probe sells: close each probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Winner adds: only into filled, non-exiting positions that are up and still fed.
      let exposure = 0;
      for (const [mint, h] of held) {
        const cost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
        exposure += Math.max(h.invested, cost);
      }
      if (sizeScale > 0) {
        for (const [mint, h] of held) {
          if (orders.length >= orderCap) break;
          if (h.exiting || !h.filled || pendingByMint.has(mint) || !traded.has(mint)) continue;
          if (h.invested >= p.stakeSol * sizeScale - 0.02) continue;
          if (now - h.lastAddSlot < 2) continue;
          const v = values.get(mint);
          const curve = state.curves.get(mint);
          if (v === undefined || curve === undefined || curve.complete) continue;
          if (v.rqSol > p.maxRqSol + 15) continue;
          if (v.price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (v.value < v.cost * (1 + p.addIfUp)) continue;
          if (flow(tapeOf(mint), now, p.window) < p.addFlowSol) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const want = Math.max(p.addSol, h.invested * p.addFrac) * sizeScale;
          let amount = Math.min(capSol, want, p.stakeSol * sizeScale - h.invested, p.maxExposureSol - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < 0.02) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          free -= amount + tx;
          exposure += amount;
          h.invested += amount;
          h.lastAddPrice = v.price;
          h.lastAddSlot = now;
        }
      }

      // New entries, strongest tape first.
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (sizeScale > 0 && held.size < p.maxMain && slotsLeft > 1) {
        const candidates: { mint: Pubkey; score: number; rqSol: number; price: number; credit: number }[] = [];
        for (const mint of traded) {
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const t = tapes.get(mint)!;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          const sig = signal(t, now, rqSol);
          if (!sig.ok) continue;
          const credit = creditOf(t);
          if (p.walletGate > 0 && credit < p.walletGate) continue;
          candidates.push({
            mint,
            credit,
            score: sig.score * (1 + 0.5 * Math.min(credit, 3)),
            rqSol,
            price: Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves),
          });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const c of candidates) {
          if (orders.length >= orderCap || held.size >= p.maxMain || slotsLeft <= 1) break;
          const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
          const scaledInitial = p.initialSol * (1 + p.walletSizeScale * Math.min(c.credit, 3));
          let amount = Math.min(capSol, scaledInitial * sizeScale, p.maxExposureSol - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < 0.012) continue;
          orders.push({
            side: 'buy',
            mint: c.mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          free -= amount + tx;
          exposure += amount;
          slotsLeft -= 1;
          const t = tapeOf(c.mint);
          t.entries++;
          held.set(c.mint, {
            opened: now,
            invested: amount,
            peakValue: 0,
            lastValue: 0,
            lastAddPrice: c.price,
            lastAddSlot: now,
            filled: false,
            exiting: false,
            banked: false,
          });
        }
      }

      // Guardrail pacing probe: top up distinct round trips on a 6-hour pace.
      if (probes.size < 1 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const elapsed = lastTime - firstTime;
        const pace = Math.min(1, elapsed / p.paceSecs);
        const need = Math.ceil(p.targetDistinct * pace);
        if (elapsed > 300 && roundTrips.size + probes.size < need) {
          let best: Pubkey | null = null;
          let bestRq = 0;
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (roundTrips.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rqSol < 4 || rqSol > 90) continue;
            const t = tapes.get(mint)!;
            if (t.created === null || now - t.created < 200) continue;
            if (flow(t, now, 30) < 0) continue;
            if (rqSol > bestRq) {
              bestRq = rqSol;
              best = mint;
            }
          }
          if (best !== null && orders.length < orderCap && free >= p.probeSol + 2 * tx) {
            orders.push({
              side: 'buy',
              mint: best,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: 500,
            });
            probes.set(best, false);
            free -= p.probeSol + tx;
          }
        }
      }

      return orders;
    },
  };
}
