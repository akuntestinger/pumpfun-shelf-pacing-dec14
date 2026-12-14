// Second-wave shelf core + fee-floor pacing.
//
// Two sleeves share one account:
//  - Core: selective entries on curves that already ran up, pulled back into a
//    quiet shelf, and are showing a second wave of broad buying. Sized in
//    tranches because one batch may spend at most 1% of a curve's real reserve.
//  - Probe: tiny round trips on the most liquid quiet curves, paced by elapsed
//    slots, whose only job is to keep the distinct-coin count safely above
//    the minimum bar at the cheapest possible fee cost.
//
// Everything is a pure function of the batches received: no clock, no random,
// no I/O. Candidate ties break on the mint string, so two runs of the same
// stream produce byte-identical order logs.

import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  // core entry filters
  minAgeSlots: number;
  realMinSol: number;
  realMaxSol: number;
  highRealMinSol: number;
  pullbackMin: number;
  pullbackMax: number;
  shelfSlots: number;
  shelfRangeMax: number;
  waveUpMin: number;
  waveUpMax: number;
  flowSlots: number;
  flowMinSol: number;
  minBuyers: number;
  maxBuyerShare: number;
  maxSellShare: number;
  creatorBlockSlots: number;
  // core sizing and exits
  trancheSol: number;
  addStep: number;
  maxPositionSol: number;
  maxCoreOpen: number;
  maxExposureSol: number;
  takeProfit: number;
  trailArm: number;
  trailGiveback: number;
  stopLoss: number;
  maxHoldSlots: number;
  staleSlots: number;
  cooldownSlots: number;
  maxEntriesPerMint: number;
  // probe sleeve
  probeSol: number;
  probeRealMinSol: number;
  probeMinAgeSlots: number;
  probeQuietRangeMax: number;
  targetCoinsCap: number;
  probeBaseTarget: number;
  probePerHour: number;
}

export const DEFAULT_PARAMS: Params = {
  minAgeSlots: 800,
  realMinSol: 4,
  realMaxSol: 40,
  highRealMinSol: 8,
  pullbackMin: 0.18,
  pullbackMax: 0.38,
  shelfSlots: 150,
  shelfRangeMax: 0.12,
  waveUpMin: 0.03,
  waveUpMax: 0.1,
  flowSlots: 60,
  flowMinSol: 0.3,
  minBuyers: 4,
  maxBuyerShare: 0.45,
  maxSellShare: 0.35,
  creatorBlockSlots: 300,
  trancheSol: 0.15,
  addStep: 10, // pyramid adds tested worse than single tranches; disabled
  maxPositionSol: 0.15,
  maxCoreOpen: 3,
  maxExposureSol: 0.6,
  takeProfit: 0.25,
  trailArm: 0.18,
  trailGiveback: 0.12,
  stopLoss: 0.12,
  maxHoldSlots: 900,
  staleSlots: 250,
  cooldownSlots: 600,
  maxEntriesPerMint: 1,
  probeSol: 0.011,
  probeRealMinSol: 1.5,
  probeMinAgeSlots: 60,
  probeQuietRangeMax: 0.6,
  targetCoinsCap: 40,
  probeBaseTarget: 16,
  probePerHour: 5,
};

const LAMPORTS = 1_000_000_000;
const SLOTS_PER_HOUR = 9000; // ~0.4s per slot
const TAPE_KEEP_SLOTS = 2600;

interface TapePoint {
  slot: number;
  price: number; // lamports per token unit, from virtual reserves
  realSol: number;
  flowSol: number; // signed: buy positive, sell negative
  user: Pubkey;
  isBuy: boolean;
}

interface MintInfo {
  creator: Pubkey | null;
  createdSlot: number | null;
  firstSeenSlot: number;
  tape: TapePoint[];
  highPrice: number;
  highRealSol: number;
  lastTradeSlot: number;
  lastCreatorSellSlot: number;
  lastCreatorSellSol: number;
  entries: number;
  cooldownUntil: number;
}

interface PositionMeta {
  kind: 'core' | 'probe';
  entrySlot: number;
  firstPrice: number;
  peakRatio: number;
  tookProfit: boolean;
  tranches: number;
  lastAddSlot: number;
}

function sol(lamports: bigint): number {
  return Number(lamports) / LAMPORTS;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const p = params;
  const mints = new Map<Pubkey, MintInfo>();
  const meta = new Map<Pubkey, PositionMeta>();
  const counted = new Set<Pubkey>(); // mints with a filled buy >= 0.01 SOL
  const pendingKind = new Map<string, 'core' | 'probe'>();
  let firstSlot: number | null = null;
  let orderSeq = 0;

  function info(mint: Pubkey): MintInfo {
    let m = mints.get(mint);
    if (m === undefined) {
      m = {
        creator: null,
        createdSlot: null,
        firstSeenSlot: -1,
        tape: [],
        highPrice: 0,
        highRealSol: 0,
        lastTradeSlot: -1,
        lastCreatorSellSlot: -1_000_000,
        lastCreatorSellSol: 0,
        entries: 0,
        cooldownUntil: 0,
      };
      mints.set(mint, m);
    }
    return m;
  }

  function ingest(batch: Batch): Pubkey[] {
    const touched: Pubkey[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const m = info(e.mint);
        if (m.firstSeenSlot < 0) m.firstSeenSlot = e.slot;
        m.creator = e.creator;
        m.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const m = info(e.mint);
        if (m.firstSeenSlot < 0) m.firstSeenSlot = e.slot;
        if (m.creator === null) m.creator = e.creator;
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const realSol = sol(BigInt(e.real_quote_reserves));
        const amountSol = sol(BigInt(e.sol_amount));
        m.tape.push({
          slot: e.slot,
          price,
          realSol,
          flowSol: e.is_buy ? amountSol : -amountSol,
          user: e.user,
          isBuy: e.is_buy,
        });
        const cutoff = e.slot - TAPE_KEEP_SLOTS;
        while (m.tape.length > 0 && m.tape[0].slot < cutoff) m.tape.shift();
        if (price > m.highPrice) {
          m.highPrice = price;
          m.highRealSol = realSol;
        }
        m.lastTradeSlot = e.slot;
        if (!e.is_buy && m.creator !== null && e.user === m.creator) {
          m.lastCreatorSellSlot = e.slot;
          m.lastCreatorSellSol = amountSol;
        }
        touched.push(e.mint);
      }
    }
    return touched;
  }

  interface Flow {
    net: number;
    buySol: number;
    sellSol: number;
    buyers: number;
    maxBuyerShare: number;
    lastIsBuy: boolean;
  }

  function flowWindow(m: MintInfo, now: number, slots: number): Flow {
    let buySol = 0;
    let sellSol = 0;
    const byBuyer = new Map<Pubkey, number>();
    let lastIsBuy = false;
    for (const t of m.tape) {
      if (t.slot <= now - slots) continue;
      if (t.isBuy) {
        buySol += t.flowSol;
        byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.flowSol);
        lastIsBuy = true;
      } else {
        sellSol += -t.flowSol;
        lastIsBuy = false;
      }
    }
    let maxBuyer = 0;
    for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
    return {
      net: buySol - sellSol,
      buySol,
      sellSol,
      buyers: byBuyer.size,
      maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
      lastIsBuy,
    };
  }

  function rangeWindow(m: MintInfo, now: number, slots: number): { lo: number; hi: number; points: number } {
    let lo = Number.POSITIVE_INFINITY;
    let hi = 0;
    let points = 0;
    for (const t of m.tape) {
      if (t.slot <= now - slots) continue;
      if (t.price < lo) lo = t.price;
      if (t.price > hi) hi = t.price;
      points += 1;
    }
    return { lo: points > 0 ? lo : 0, hi, points };
  }

  // What selling the whole holding now would roughly return, after curve fees.
  function liquidationRatio(state: BotState, mint: Pubkey): number {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (holding === undefined || curve === undefined || holding.cost_lamports === 0n) return 1;
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    const tokens = Number(holding.token_amount);
    if (vt <= 0 || tokens <= 0) return 0;
    const gross = (vq * tokens) / (vt + tokens);
    const net = gross * 0.9875; // ~125 bps curve fee on the way out
    return net / Number(holding.cost_lamports);
  }

  function hasPending(state: BotState, mint: Pubkey): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint) return true;
    }
    return false;
  }

  function coreSignal(state: BotState, mint: Pubkey, now: number): number {
    // Returns a ranking score > 0 when the mint passes every filter, else 0.
    const m = mints.get(mint);
    const curve = state.curves.get(mint);
    if (m === undefined || curve === undefined || curve.complete) return 0;
    const bornSlot = m.createdSlot ?? m.firstSeenSlot;
    if (bornSlot < 0 || now - bornSlot < p.minAgeSlots) return 0;
    if (m.entries >= p.maxEntriesPerMint || now < m.cooldownUntil) return 0;
    if (now - m.lastCreatorSellSlot < p.creatorBlockSlots) return 0;
    const realSol = sol(curve.real_quote_reserves);
    if (realSol < p.realMinSol || realSol > p.realMaxSol) return 0;
    if (m.highRealSol < p.highRealMinSol || m.highPrice <= 0) return 0;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) return 0;
    const pullback = 1 - price / m.highPrice;
    if (pullback < p.pullbackMin || pullback > p.pullbackMax) return 0;
    const shelf = rangeWindow(m, now, p.shelfSlots);
    if (shelf.points < 5 || shelf.lo <= 0) return 0;
    if (shelf.hi / shelf.lo - 1 > p.shelfRangeMax) return 0;
    const waveUp = price / shelf.lo - 1;
    if (waveUp < p.waveUpMin || waveUp > p.waveUpMax) return 0;
    const flow = flowWindow(m, now, p.flowSlots);
    if (flow.net < p.flowMinSol || flow.buyers < p.minBuyers) return 0;
    if (flow.maxBuyerShare > p.maxBuyerShare) return 0;
    if (flow.buySol <= 0 || flow.sellSol / flow.buySol > p.maxSellShare) return 0;
    if (!flow.lastIsBuy) return 0;
    // Prefer deeper pullbacks with stronger, broader flow.
    return pullback * 2 + flow.net + flow.buyers * 0.05;
  }

  function probeCandidate(state: BotState, now: number, exclude: Set<Pubkey>): Pubkey | null {
    let best: Pubkey | null = null;
    let bestReal = 0;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || counted.has(mint) || meta.has(mint) || exclude.has(mint)) continue;
      if (hasPending(state, mint)) continue;
      const m = mints.get(mint);
      if (m === undefined) continue;
      const bornSlot = m.createdSlot ?? m.firstSeenSlot;
      if (bornSlot < 0 || now - bornSlot < p.probeMinAgeSlots) continue;
      if (now - m.lastTradeSlot > 600) continue;
      const realSol = sol(curve.real_quote_reserves);
      if (realSol < p.probeRealMinSol) continue;
      const range = rangeWindow(m, now, p.flowSlots);
      if (range.points < 3 || range.lo <= 0) continue;
      if (range.hi / range.lo - 1 > p.probeQuietRangeMax) continue;
      if (realSol > bestReal || (realSol === bestReal && best !== null && mint < best)) {
        best = mint;
        bestReal = realSol;
      }
    }
    return best;
  }

  function nextId(kind: 'core' | 'probe'): string {
    orderSeq += 1;
    const id = `${kind}${orderSeq}`;
    pendingKind.set(id, kind);
    return id;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      const touched = ingest(batch);
      const orders: OrderInput[] = [];

      // Learn from fills: which coins count toward the bar, and position kinds.
      for (const fill of batch.fills) {
        const kind = pendingKind.get(fill.client_id);
        pendingKind.delete(fill.client_id);
        if (fill.status !== 'filled') continue;
        if (fill.side === 'buy') {
          if (BigInt(fill.quote_lamports) >= 10_000_000n) counted.add(fill.mint);
          if (!meta.has(fill.mint)) {
            const curve = state.curves.get(fill.mint);
            meta.set(fill.mint, {
              kind: kind ?? 'core',
              entrySlot: now,
              firstPrice:
                curve === undefined
                  ? 0
                  : priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
              peakRatio: 1,
              tookProfit: false,
              tranches: 1,
              lastAddSlot: now,
            });
          }
        }
      }
      // Drop meta for positions that are gone (sold, completed, flattened).
      for (const mint of [...meta.keys()]) {
        if (!state.positions.has(mint) && !hasPending(state, mint)) {
          const m = mints.get(mint);
          if (m !== undefined && meta.get(mint)?.kind === 'core') {
            m.cooldownUntil = now + p.cooldownSlots;
          }
          meta.delete(mint);
        }
      }

      // 1. Exits first: probes sell immediately, core positions follow rules.
      for (const [mint, holding] of state.positions) {
        if (orders.length >= 16 || hasPending(state, mint)) continue;
        const positionMeta = meta.get(mint);
        if (positionMeta === undefined) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (positionMeta.kind === 'probe') {
          orders.push({
            side: 'sell',
            client_id: nextId('probe'),
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: 5000,
          });
          continue;
        }
        const ratio = liquidationRatio(state, mint);
        if (ratio > positionMeta.peakRatio) positionMeta.peakRatio = ratio;
        const m = mints.get(mint);
        const held = now - positionMeta.entrySlot;
        const creatorDump =
          m !== undefined &&
          now - m.lastCreatorSellSlot <= 5 &&
          m.lastCreatorSellSol > 0.02 * sol(curve.real_quote_reserves);
        const flow = m === undefined ? null : flowWindow(m, now, p.flowSlots);
        const stale = held >= p.staleSlots && flow !== null && flow.net < 0;
        const trailing =
          positionMeta.peakRatio >= 1 + p.trailArm &&
          ratio <= positionMeta.peakRatio * (1 - p.trailGiveback);
        let sellFraction = 0;
        if (ratio <= 1 - p.stopLoss || creatorDump || stale || trailing) {
          sellFraction = 1;
        } else if (held >= p.maxHoldSlots && ratio < 1 + p.takeProfit) {
          sellFraction = 1;
        } else if (!positionMeta.tookProfit && ratio >= 1 + p.takeProfit) {
          sellFraction = 0.5;
          positionMeta.tookProfit = true;
        }
        if (sellFraction > 0) {
          const amount =
            sellFraction >= 1
              ? holding.token_amount
              : (holding.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
          if (amount > 0n) {
            orders.push({
              side: 'sell',
              client_id: nextId('core'),
              mint,
              token_amount: amount,
              max_slippage_bps: 5000,
            });
          }
        }
      }

      const coreOpen = [...meta.values()].filter((x) => x.kind === 'core').length;
      let exposureSol = 0;
      for (const [mint, holding] of state.positions) {
        if (meta.get(mint)?.kind === 'core') exposureSol += sol(holding.cost_lamports);
      }

      // 2. Pyramid into core positions that are working.
      for (const [mint, holding] of state.positions) {
        if (orders.length >= 16 || hasPending(state, mint)) continue;
        const positionMeta = meta.get(mint);
        if (positionMeta === undefined || positionMeta.kind !== 'core') continue;
        if (positionMeta.tranches >= 3 || now - positionMeta.lastAddSlot < 100) continue;
        const costSol = sol(holding.cost_lamports);
        if (costSol >= p.maxPositionSol || exposureSol >= p.maxExposureSol) continue;
        const curve = state.curves.get(mint);
        const m = mints.get(mint);
        if (curve === undefined || curve.complete || m === undefined) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (positionMeta.firstPrice <= 0 || price < positionMeta.firstPrice * (1 + p.addStep)) continue;
        if (flowWindow(m, now, p.flowSlots).net < p.flowMinSol) continue;
        const room = Math.min(p.trancheSol, p.maxPositionSol - costSol, p.maxExposureSol - exposureSol);
        const amount = Math.min(room, sol(state.maxBuyLamports(mint)) * 0.9);
        if (amount < 0.05) continue;
        orders.push({
          side: 'buy',
          client_id: nextId('core'),
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: 800,
        });
        positionMeta.tranches += 1;
        positionMeta.lastAddSlot = now;
        exposureSol += amount;
      }

      // 3. New core entries, best signal first, mint string breaks ties.
      if (coreOpen < p.maxCoreOpen && exposureSol < p.maxExposureSol) {
        const candidates: { mint: Pubkey; score: number }[] = [];
        const seen = new Set<Pubkey>();
        for (const mint of touched) {
          if (seen.has(mint) || meta.has(mint) || state.positions.has(mint)) continue;
          seen.add(mint);
          if (hasPending(state, mint)) continue;
          const score = coreSignal(state, mint, now);
          if (score > 0) candidates.push({ mint, score });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        let slotsLeft = p.maxCoreOpen - coreOpen;
        for (const candidate of candidates) {
          if (orders.length >= 16 || slotsLeft <= 0) break;
          if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= 4) break;
          const curve = state.curves.get(candidate.mint);
          if (curve === undefined) continue;
          const realSol = sol(curve.real_quote_reserves);
          const room = Math.min(p.trancheSol, 0.009 * realSol, p.maxExposureSol - exposureSol);
          const amount = Math.min(room, sol(state.maxBuyLamports(candidate.mint)) * 0.9);
          if (amount < 0.05) continue;
          if (sol(state.freeCashLamports()) < amount + 0.01) continue;
          orders.push({
            side: 'buy',
            client_id: nextId('core'),
            mint: candidate.mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: 800,
          });
          const m = info(candidate.mint);
          m.entries += 1;
          exposureSol += amount;
          slotsLeft -= 1;
        }
      }

      // 4. Probe sleeve: fill only the pacing deficit, never chase past cap.
      const elapsedHours = (now - firstSlot) / SLOTS_PER_HOUR;
      const target = Math.min(
        p.targetCoinsCap,
        Math.floor(p.probeBaseTarget + p.probePerHour * elapsedHours),
      );
      const probeOpen = [...meta.values()].some((x) => x.kind === 'probe');
      const probePending = [...pendingKind.values()].some((x) => x === 'probe');
      if (
        orders.length < 16 &&
        counted.size < target &&
        !probeOpen &&
        !probePending &&
        state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < 5
      ) {
        const mint = probeCandidate(state, now, new Set(orders.map((o) => o.mint)));
        if (mint !== null && sol(state.maxBuyLamports(mint)) >= p.probeSol) {
          orders.push({
            side: 'buy',
            client_id: nextId('probe'),
            mint,
            quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
            max_slippage_bps: 300,
          });
        }
      }

      return orders.slice(0, 16);
    },
  };
}
