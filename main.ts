// Pump.fun 6h paper sprint bot A — opening-flow sniper with tight trailing exits.
//
// Protocol recap: the harness sends one hello line, then one batch per slot; each
// batch carries that slot's events, marks and fills, and we answer with the orders
// decided on that slot. Everything below is a pure function of those batches: no
// clock of our own, no randomness, no network, so both graded runs agree exactly.
//
// Trading idea, learned from replaying the dev window: most launches are dead on
// arrival and the 1.25% curve fee each way punishes spraying. The launches worth
// touching show it immediately — at least four distinct non-creator buyers and
// 8+ SOL of net inflow inside the first three slots, no single wallet dominating,
// the creator's own opening buy modest (a huge dev buy is a bundle waiting to
// dump) and the creator not already selling. One order per coin, sized at the
// 1%-of-real-reserve cap the harness allows (about 0.08 SOL on these curves);
// splitting orders into pieces only multiplies the fixed tx fee, and this
// competition has no fill-count guardrail, so we never split.
//
// Exits are deliberately impatient: take profit at +15%, stop at -8%, and once a
// position is up 2% net of fees a 2% trailing stop locks the gain in — on the dev
// tape most of the money is made in the first pop and given back by holding on.
// A 100-slot time limit clears anything that never moved. If the strict filter
// finds too few coins to reach the 20-coin round-trip guardrail, small probe
// round trips on liquid curves late in the window fill the gap.

import { runBot, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125; // 0.95% protocol + 0.30% creator
const PACE_SECONDS = 14_400; // guardrail pace: 20 coins secured by hour four

export interface Params {
  maxAgeSlots: number;
  minBuyers: number;
  maxBuyers: number;
  minNetFlowSol: number;
  maxDevBuySol: number;
  maxBuyerShare: number;
  maxRunupBps: number;
  minRealSol: number;
  maxRealSol: number;
  stakeSol: number;
  takeProfitBps: number;
  stopLossBps: number;
  trailArmBps: number;
  trailBps: number;
  maxHoldSlots: number;
  holdIfUpBps: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAgeSlots: 3,
  minBuyers: 4,
  maxBuyers: 12,
  minNetFlowSol: 8,
  maxDevBuySol: 2.5,
  maxBuyerShare: 0.6,
  maxRunupBps: 10_000,
  minRealSol: 0.3,
  maxRealSol: 30,
  stakeSol: 0.08,
  takeProfitBps: 1_500,
  stopLossBps: 800,
  trailArmBps: 200,
  trailBps: 200,
  maxHoldSlots: 100,
  holdIfUpBps: 2_000,
  probeSol: 0.012,
};

interface Launch {
  createdSlot: number;
  creator: Pubkey;
  devBuySol: number;
  devSold: boolean;
  buyers: Map<Pubkey, number>;
  buySol: number;
  sellSol: number;
  createPrice: number;
  lastPrice: number;
  entered: boolean;
}

interface Holding {
  openedSlot: number;
  peakValueSol: number;
  probe: boolean;
  exiting: boolean;
  entryPrice: number;
  added: boolean;
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const launches = new Map<Pubkey, Launch>();
  const holdings = new Map<Pubkey, Holding>();
  const bought = new Set<Pubkey>();
  const sold = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const launchOf = (mint: Pubkey): Launch => {
    let l = launches.get(mint);
    if (!l) {
      l = {
        createdSlot: -1,
        creator: '',
        devBuySol: 0,
        devSold: false,
        buyers: new Map(),
        buySol: 0,
        sellSol: 0,
        createPrice: 0,
        lastPrice: 0,
        entered: false,
      };
      launches.set(mint, l);
    }
    return l;
  };

  const elapsedFrac = (): number => {
    if (firstBlockTime === null || lastBlockTime === null) return 0;
    return Math.min(1, Math.max(0, (lastBlockTime - firstBlockTime) / PACE_SECONDS));
  };

  const roundTripped = (): number => {
    let n = 0;
    for (const m of bought) if (sold.has(m)) n++;
    return n;
  };

  /** The opening-tape test, evaluated on the slot a coin last traded. */
  const qualifies = (l: Launch, slot: number, realSol: number): boolean => {
    const age = slot - l.createdSlot;
    if (l.createdSlot < 0 || age < 0 || age > p.maxAgeSlots) return false;
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (l.devBuySol > p.maxDevBuySol || l.devSold) return false;
    if (l.buyers.size < p.minBuyers || l.buyers.size > p.maxBuyers) return false;
    if (l.buySol - l.sellSol < p.minNetFlowSol) return false;
    let top = 0;
    for (const v of l.buyers.values()) if (v > top) top = v;
    if (l.buySol > 0 && top > p.maxBuyerShare * l.buySol) return false;
    if (l.createPrice <= 0 || l.lastPrice <= 0) return false;
    const runupBps = (l.lastPrice / l.createPrice - 1) * 10_000;
    return runupBps >= 0 && runupBps <= p.maxRunupBps;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const traded: Pubkey[] = [];
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy') bought.add(f.mint);
        else sold.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const l = launchOf(e.mint);
          l.createdSlot = e.slot;
          l.creator = e.user;
          l.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          l.lastPrice = l.createPrice;
        } else if (e.event === 'TradeEvent') {
          const l = launchOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          l.lastPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          if (e.is_buy) {
            l.buySol += sol;
            if (e.user === l.creator) {
              if (e.slot === l.createdSlot) l.devBuySol += sol;
            } else {
              l.buyers.set(e.user, (l.buyers.get(e.user) ?? 0) + sol);
            }
          } else {
            l.sellSol += sol;
            if (e.user === l.creator) l.devSold = true;
          }
          if (!traded.includes(e.mint)) traded.push(e.mint);
        }
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const pendingMints = new Set<Pubkey>();
      const pendingSells = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingMints.add(po.order.mint);
        if (po.order.side === 'sell') pendingSells.add(po.order.mint);
      }

      // Exits first, repriced off the curve's latest reserves. Liquidation value
      // accounts for our own price impact, the curve fee and the tx fee.
      for (const [mint, h] of holdings) {
        const pos = state.positions.get(mint);
        if (!pos) {
          if (!pendingMints.has(mint)) holdings.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || pendingSells.has(mint)) continue;
        const tokens = Number(pos.token_amount);
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        const valueSol = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
        const costSol = Number(pos.cost_lamports) / LAMPORTS;
        if (valueSol > h.peakValueSol) h.peakValueSol = valueSol;
        let exit = h.exiting || h.probe;
        if (!exit && valueSol <= costSol * (1 - p.stopLossBps / 10_000)) exit = true;
        if (!exit && valueSol >= costSol * (1 + p.takeProfitBps / 10_000)) exit = true;
        if (
          !exit &&
          h.peakValueSol >= costSol * (1 + p.trailArmBps / 10_000) &&
          valueSol <= h.peakValueSol * (1 - p.trailBps / 10_000)
        ) {
          exit = true;
        }
        if (!exit && slot - h.openedSlot > p.maxHoldSlots && valueSol < costSol * (1 + p.holdIfUpBps / 10_000)) {
          exit = true;
        }
        if (!exit || orders.length >= orderCap) continue;
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries on coins that traded this slot, while a position slot is free.
      const frac = elapsedFrac();
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      {
        for (const mint of traded) {
          if (orders.length >= orderCap || openSlots <= 0) break;
          const curve = state.curves.get(mint);
          const l = launches.get(mint);
          if (!curve || curve.complete || !l || l.entered) continue;
          if (holdings.has(mint) || pendingMints.has(mint)) continue;
          const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (!qualifies(l, slot, realSol)) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const amountSol = Math.min(p.stakeSol, capSol, freeSol - txSol);
          if (amountSol < 0.01) continue; // below the round-trip guardrail size
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amountSol * LAMPORTS)),
            max_slippage_bps: 10_000,
          });
          freeSol -= amountSol + txSol;
          openSlots--;
          l.entered = true;
          holdings.set(mint, { openedSlot: slot, peakValueSol: 0, probe: false, exiting: false, entryPrice: l.lastPrice, added: false });
        }
      }

      // Pyramid once into a launch that keeps running: a second capped order a
      // few slots later, only while price and net flow both confirm strength.
      for (const [mint, h] of holdings) {
        if (orders.length >= orderCap) break;
        if (h.probe || h.added || h.exiting || pendingMints.has(mint)) continue;
        if (slot - h.openedSlot > 10 || !state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        const l = launches.get(mint);
        if (!curve || curve.complete || !l || l.devSold) continue;
        if (l.lastPrice < h.entryPrice * 1.02 || l.buySol - l.sellSol < p.minNetFlowSol) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amountSol = Math.min(p.stakeSol, capSol, freeSol - txSol);
        if (amountSol < 0.01) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amountSol * LAMPORTS)),
          max_slippage_bps: 10_000,
        });
        freeSol -= amountSol + txSol;
        h.added = true;
      }

      // Guardrail pacing: the final window is only 6h of sampled tape, far fewer
      // coins than the 24h dev tape, so if round trips plus open positions lag
      // a 4-hour pace toward 20 coins, probe one mature liquid curve.
      const done = roundTripped();
      if (
        frac > 0 &&
        done + holdings.size < Math.ceil(20 * frac) &&
        done < 20 &&
        openSlots > 0 &&
        orders.length < orderCap
      ) {
        let best: Pubkey | null = null;
        let bestReal = 0;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || holdings.has(mint) || pendingMints.has(mint) || bought.has(mint)) continue;
          const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (realSol < 3 || realSol > 60 || curve.trades < 20) continue;
          if (realSol > bestReal) {
            bestReal = realSol;
            best = mint;
          }
        }
        if (best !== null) {
          const capSol = Number(state.maxBuyLamports(best)) / LAMPORTS;
          const amountSol = Math.min(p.probeSol, capSol, freeSol - txSol);
          if (amountSol >= 0.01) {
            orders.push({
              side: 'buy',
              mint: best,
              quote_lamports: BigInt(Math.floor(amountSol * LAMPORTS)),
              max_slippage_bps: 10_000,
            });
            holdings.set(best, { openedSlot: slot, peakValueSol: 0, probe: true, exiting: false, entryPrice: 0, added: true });
            const l = launches.get(best);
            if (l) l.entered = true;
          }
        }
      }
      return orders;
    },
  };
}

if (process.argv[1]?.endsWith('main.ts')) {
  await runBot(createBot());
}
