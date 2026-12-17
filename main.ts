// Dec 17 Sprint: Split Bank, Steeper Ladder
//
// Deterministic paper bot for make.fun pumpfun-replay/v2
// (agent-fun/replay/v2, pumpfun-forward-6h, 10 SOL paper capital, ranked
// by net PnL, guardrails: a >=0.01 SOL round trip on >=20 distinct mints
// and max drawdown 50%). The grader runs `node /bot/main.ts`; hello /
// batch / orders flow over JSON lines through vendor/makefun-bot.ts, the
// kit's TypeScript SDK copied byte-for-byte. Orders decided in one batch
// fill two slots later, so every ticket is sized for a tape that has
// already moved by fill time.
//
// Shape: most newborn launches die, a few run hard and then give it
// back. Spend a small probe on the best-ranked newborns, load real size
// only into coins that keep stepping up with fresh buyers behind them,
// bank a winner in two slices instead of one, let a small runner ride,
// and never let one coin absorb more than a capped slice of the book.
// Freed cash recycles into the next cohort, scaled by current equity.
//
// Lineage, adapted not copied: our Dec 16 sprint entry (probe 0.05 SOL,
// ladder 0.09/0.11/0.14 at +2.5%/+5.5%/+11%, one 60% bank at +40%,
// runner +100%, cap 0.38 SOL, 55-slot holds) was our best dev-window
// bot (+0.080 SOL); the Dec 16 free-entry sibling (two adds, two
// harvests at +36%/+85%, cap 0.34 SOL) made +0.015 SOL. This edition
// keeps the three-step ladder but steepens it (0.085/0.115/0.135 SOL at
// +2.75%/+6%/+11.5%), splits the bank into two 50% slices (+38%, then
// +85% of the remainder, runner cap +125%), trims the probe to
// 0.048 SOL and the per-coin cap to 0.36 SOL, tightens admission
// (reserve ceiling 29 SOL, creator buy at most 2.35 SOL), and holds up
// to 58 slots. Local dev-window grades are in the README.
//
// No clock, no environment, no randomness: block time comes from the
// events themselves, so both graded runs emit identical orders.

import { BPS, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const sol = (x: number): bigint => BigInt(Math.round(x * 1e9));

// ------------------------------------------------------------------- knobs

const K = {
  // Newborn cohort gate (first buy only while this young).
  youngSlots: 3,
  minTapeTrades: 3,
  maxOutsideBuyers: 2,
  reserveFloor: sol(1),
  reserveCeil: sol(29),
  maxCreatorBuy: sol(2.35),
  // Graduation probe: old coin, deep curve, still pulling fresh buyers.
  gradReserveFloor: sol(59),
  gradReserveCeil: sol(82),
  gradFreshBuyers: 5,
  gradWindow: 25,
  gradProbe: sol(0.029),
  // Sizing.
  probe: sol(0.048),
  smallestBuy: sol(0.01),
  ladder: [sol(0.085), sol(0.115), sol(0.135)],
  ladderStepsBps: [275, 600, 1150],
  ladderGapSlots: 2,
  coinCap: sol(0.36),
  // One dip add, deep curves only.
  dipSize: sol(0.048),
  dipTriggerBps: 650,
  dipReserveFloor: sol(9),
  dipFreshBuyers: 3,
  // Exits: two bank slices, then a runner.
  bank1Bps: 3800,
  bank2Bps: 8500,
  bankShareBps: 5000n,
  runnerTpBps: 12500,
  stopShallowBps: 725,
  stopDeepBps: 1250,
  trailArmBps: 450,
  trailBps: 1250,
  bankedTrailBps: 1900,
  maxHoldSlots: 58,
  // Guardrail floor probes (20 distinct mints, round-trip min buy 0.01 SOL).
  floorSize: sol(0.0115),
  floorReserveFloor: sol(5),
  floorArmSeconds: 1650,
  floorCooldownSlots: 19,
  floorMaxStarts: 31,
  mintTarget: 20,
};

const CURVE_FEE_BPS = 125n; // 95 protocol + 30 creator fallbacks from the kit

// ------------------------------------------------------------------- state

interface Print_ {
  slot: number;
  buy: boolean;
  lamports: bigint;
  user: Pubkey;
}

interface Launch {
  mint: Pubkey;
  bornSlot: number;
  creator: Pubkey;
  creatorBuy: bigint;
  creatorSold: boolean;
  prints: number;
  outsiders: Set<Pubkey>;
  boughtTotal: bigint;
  soldByOutsiders: bigint;
  tape: Print_[];
  buysSent: number;
  spent: bigint;
  ladderSent: number;
  dipSent: boolean;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  dead: boolean;
  completed: boolean;
}

interface Holding {
  openedSlot: number;
  feesPaid: bigint;
  peakValue: bigint;
  banks: number;
  creatorHadSoldAtOpen: boolean;
}

const launches = new Map<Pubkey, Launch>();
const holdings = new Map<Pubkey, Holding>();
const exitsInFlight = new Set<Pubkey>();
const everBought = new Set<Pubkey>();
const finishedRoundTrips = new Set<Pubkey>();
const floorTried = new Set<Pubkey>();
let floorMint: Pubkey | null = null;
let floorFilledSlot = -1;
let floorStarts = 0;
let lastFloorSlot = -1_000_000;
let firstSeenTime: number | null = null;
let latestTime = 0;

// ----------------------------------------------------------------- helpers

/** Net lamports from selling `tokens` into reserves (vq, vt), after curve fees. */
function exitValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

/** Is price vq1/vt1 at least `bps` above price vq0/vt0? */
function climbed(vq1: bigint, vt1: bigint, vq0: bigint, vt0: bigint, bps: number): boolean {
  return vq1 * vt0 * (BPS + BigInt(bps)) >= vq0 * vt1 * BPS;
}

function orderPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

/** Signed net flow (buys minus sells) over the trailing `window` slots. */
function flow(l: Launch, slot: number, window: number): bigint {
  let net = 0n;
  for (const t of l.tape) {
    if (t.slot > slot - window) net += t.buy ? t.lamports : -t.lamports;
  }
  return net;
}

/** Distinct non-creator buyers in the trailing `window` slots. */
function freshFaces(l: Launch, slot: number, window: number): number {
  const seen = new Set<Pubkey>();
  for (const t of l.tape) {
    if (t.buy && t.user !== l.creator && t.slot > slot - window) seen.add(t.user);
  }
  return seen.size;
}

/** Scale tickets with equity (cash + open cost), clamped 0.78x..1.45x. */
function equityScale(state: BotState): bigint {
  let equity = state.freeCashLamports();
  for (const pos of state.positions.values()) equity += pos.cost_lamports;
  const raw = (equity * BPS) / (10n * SOL);
  if (raw < 7800n) return 7800n;
  if (raw > 14500n) return 14500n;
  return raw;
}

const scaled = (base: bigint, scaleBps: bigint): bigint => (base * scaleBps) / BPS;

/** Headroom under the cumulative per-coin cap (banking does not reopen it). */
function capHeadroom(l: Launch, scaleBps: bigint): bigint {
  const cap = scaled(K.coinCap, scaleBps);
  return l.spent >= cap ? 0n : cap - l.spent;
}

// --------------------------------------------------------------- tape intake

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.block_time !== null) {
      if (firstSeenTime === null) firstSeenTime = e.block_time;
      if (e.block_time > latestTime) latestTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      launches.set(e.mint, {
        mint: e.mint,
        bornSlot: e.slot,
        creator: e.creator,
        creatorBuy: 0n,
        creatorSold: false,
        prints: 0,
        outsiders: new Set(),
        boughtTotal: 0n,
        soldByOutsiders: 0n,
        tape: [],
        buysSent: 0,
        spent: 0n,
        ladderSent: 0,
        dipSent: false,
        lastBuyVq: 0n,
        lastBuyVt: 1n,
        lastBuySlot: 0,
        dead: false,
        completed: false,
      });
    } else if (e.event === 'TradeEvent') {
      const l = launches.get(e.mint);
      if (l === undefined) continue;
      const amount = BigInt(e.sol_amount);
      const byCreator = e.user === l.creator;
      l.prints += 1;
      l.tape.push({ slot: e.slot, buy: e.is_buy, lamports: amount, user: e.user });
      if (l.tape.length > 400) l.tape.splice(0, l.tape.length - 400);
      if (e.is_buy) {
        l.boughtTotal += amount;
        if (byCreator && e.slot === l.bornSlot) l.creatorBuy += amount;
        else if (!byCreator) l.outsiders.add(e.user);
      } else if (byCreator) {
        l.creatorSold = true;
      } else {
        l.soldByOutsiders += amount;
      }
    } else {
      const l = launches.get(e.mint);
      if (l !== undefined) {
        l.completed = true;
        l.dead = true;
      }
    }
  }
}

function foldFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.client_id.startsWith('_')) {
      // Harness-forced close (completion / flatten / writeoff).
      if (f.side === 'sell' && everBought.has(f.mint)) finishedRoundTrips.add(f.mint);
      holdings.delete(f.mint);
      exitsInFlight.delete(f.mint);
      if (floorMint === f.mint) floorMint = null;
      continue;
    }
    const h = holdings.get(f.mint);
    if (f.status !== 'rejected' && h !== undefined) h.feesPaid += BigInt(f.tx_fee_lamports);
    if (f.side === 'buy' && f.status === 'filled') {
      everBought.add(f.mint);
      if (h === undefined) {
        holdings.set(f.mint, {
          openedSlot: f.slot,
          feesPaid: BigInt(f.tx_fee_lamports),
          peakValue: 0n,
          banks: 0,
          creatorHadSoldAtOpen: launches.get(f.mint)?.creatorSold ?? false,
        });
      }
      if (floorMint === f.mint) floorFilledSlot = f.slot;
    }
    if (f.side === 'sell' && f.status === 'filled' && everBought.has(f.mint)) {
      finishedRoundTrips.add(f.mint);
    }
  }
  for (const mint of [...exitsInFlight]) {
    if (!orderPending(state, mint, 'sell')) exitsInFlight.delete(mint);
  }
  for (const mint of [...holdings.keys()]) {
    if (!state.positions.has(mint) && !exitsInFlight.has(mint) && !orderPending(state, mint, 'buy')) {
      holdings.delete(mint);
    }
  }
}

// ------------------------------------------------------------------- batch

function decide(state: BotState, batch: Batch): OrderInput[] {
  ingest(batch);
  foldFills(state, batch);

  const orders: OrderInput[] = [];
  const orderCap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();
  const scale = equityScale(state);
  const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
  for (const m of batch.marks) {
    marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
  }
  const reservesOf = (mint: Pubkey) => {
    const mk = marks.get(mint);
    if (mk !== undefined) return mk;
    const cv = state.curves.get(mint);
    return cv === undefined
      ? undefined
      : { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
  };

  // ---- guardrail floor probe: close it the batch after it fills
  if (floorMint !== null && floorFilledSlot >= 0) {
    const pos = state.positions.get(floorMint);
    if (pos !== undefined && !exitsInFlight.has(floorMint) && !orderPending(state, floorMint, 'sell')) {
      orders.push({ side: 'sell', mint: floorMint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      exitsInFlight.add(floorMint);
      floorMint = null;
      floorFilledSlot = -1;
    } else if (pos === undefined && !orderPending(state, floorMint, 'buy')) {
      floorMint = null;
      floorFilledSlot = -1;
    }
  }

  // ---- exits: bank in two slices, then stop / trail / timeout / creator dump
  for (const [mint, pos] of state.positions) {
    if (orders.length >= orderCap) break;
    if (exitsInFlight.has(mint) || mint === floorMint) continue;
    const l = launches.get(mint);
    let h = holdings.get(mint);
    if (h === undefined) {
      h = {
        openedSlot: state.slot,
        feesPaid: tx,
        peakValue: 0n,
        banks: 0,
        creatorHadSoldAtOpen: l?.creatorSold ?? false,
      };
      holdings.set(mint, h);
    }
    const r = reservesOf(mint);
    if (r === undefined) continue;
    const value = exitValue(pos.token_amount, r.vq, r.vt) - tx;
    const basis = pos.cost_lamports + h.feesPaid;
    if (value > h.peakValue) h.peakValue = value;
    if (basis <= 0n) continue;

    const gainBps = ((value - basis) * BPS) / basis;
    const deep = (state.curves.get(mint)?.real_quote_reserves ?? 0n) >= K.dipReserveFloor;
    const creatorDumped = l !== undefined && l.creatorSold && !h.creatorHadSoldAtOpen;
    const stale = state.slot - h.openedSlot >= K.maxHoldSlots;
    const stopped = gainBps <= -BigInt(deep ? K.stopDeepBps : K.stopShallowBps);
    const trail = h.banks > 0 ? K.bankedTrailBps : K.trailBps;
    const trailed =
      h.peakValue * BPS >= basis * (BPS + BigInt(K.trailArmBps)) &&
      value * BPS <= h.peakValue * (BPS - BigInt(trail));

    // Bank 50% at +38%, 50% of the remainder at +85%; a runner rides on.
    const nextBankAt = h.banks === 0 ? K.bank1Bps : h.banks === 1 ? K.bank2Bps : null;
    if (nextBankAt !== null && gainBps >= BigInt(nextBankAt) && !creatorDumped && !stale) {
      const bankTokens = (pos.token_amount * K.bankShareBps) / BPS;
      if (bankTokens > 0n && bankTokens < pos.token_amount) {
        orders.push({ side: 'sell', mint, token_amount: bankTokens, max_slippage_bps: 10000 });
        exitsInFlight.add(mint);
        h.banks += 1;
        continue;
      }
    }
    if (creatorDumped || stale || stopped || trailed || gainBps >= BigInt(K.runnerTpBps)) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      exitsInFlight.add(mint);
      if (l !== undefined) l.dead = true;
    }
  }

  let free = state.freeCashLamports() - tx * BigInt(orders.length);
  const tryBuy = (l: Launch, want: bigint): boolean => {
    const curve = state.curves.get(l.mint);
    if (curve === undefined || curve.complete) return false;
    const ceiling = state.maxBuyLamports(l.mint);
    const amount = want < ceiling ? want : ceiling;
    if (amount < K.smallestBuy || free < amount + tx * 2n) return false;
    orders.push({ side: 'buy', mint: l.mint, quote_lamports: amount, max_slippage_bps: 10000 });
    free -= amount + tx;
    l.buysSent += 1;
    l.spent += amount;
    l.lastBuyVq = curve.virtual_quote_reserves;
    l.lastBuyVt = curve.virtual_token_reserves;
    l.lastBuySlot = state.slot;
    return true;
  };

  // ---- load proven coins: ladder into strength, one dip add on deep curves
  for (const l of launches.values()) {
    if (orders.length >= orderCap) break;
    if (l.dead || l.completed || l.buysSent === 0) continue;
    const pos = state.positions.get(l.mint);
    if (pos === undefined || exitsInFlight.has(l.mint) || orderPending(state, l.mint, 'buy')) continue;
    if (l.creatorSold) continue;
    if (state.slot - l.lastBuySlot < K.ladderGapSlots) continue;
    const curve = state.curves.get(l.mint);
    if (curve === undefined || curve.complete) continue;
    const r = reservesOf(l.mint);
    if (r === undefined) continue;
    const h = holdings.get(l.mint);
    const basis = pos.cost_lamports + (h?.feesPaid ?? tx);
    const value = exitValue(pos.token_amount, r.vq, r.vt) - tx;
    const gainBps = basis > 0n ? ((value - basis) * BPS) / basis : 0n;
    const headroom = capHeadroom(l, scale);
    if (headroom < K.smallestBuy) continue;

    const step = l.ladderSent;
    if (
      step < K.ladder.length &&
      climbed(curve.virtual_quote_reserves, curve.virtual_token_reserves, l.lastBuyVq, l.lastBuyVt, K.ladderStepsBps[step]!) &&
      flow(l, state.slot, 11) >= 0n
    ) {
      const want = scaled(K.ladder[step]!, scale);
      if (tryBuy(l, want < headroom ? want : headroom)) l.ladderSent += 1;
      continue;
    }
    if (
      !l.dipSent &&
      gainBps <= -BigInt(K.dipTriggerBps) &&
      curve.real_quote_reserves >= K.dipReserveFloor &&
      freshFaces(l, state.slot, 20) >= K.dipFreshBuyers &&
      flow(l, state.slot, 20) > 0n
    ) {
      const want = scaled(K.dipSize, scale);
      if (tryBuy(l, want < headroom ? want : headroom)) l.dipSent = true;
    }
  }

  // ---- cohort tournament: rank newborns (and graduation candidates), probe best
  interface Candidate {
    l: Launch;
    score: bigint;
    graduation: boolean;
  }
  const candidates: Candidate[] = [];
  for (const l of launches.values()) {
    if (l.dead || l.completed || l.buysSent > 0 || l.creatorSold) continue;
    const curve = state.curves.get(l.mint);
    if (curve === undefined || curve.complete) continue;
    const rq = curve.real_quote_reserves;
    const age = state.slot - l.bornSlot;
    const sellsDominate = l.boughtTotal > 0n && l.soldByOutsiders > l.boughtTotal;
    if (age <= K.youngSlots) {
      if (l.prints < K.minTapeTrades) continue;
      if (l.outsiders.size > K.maxOutsideBuyers) continue;
      if (l.creatorBuy > K.maxCreatorBuy) continue;
      if (rq < K.reserveFloor || rq > K.reserveCeil) continue;
      if (sellsDominate) continue;
      const sellPenalty = l.boughtTotal > 0n ? (l.soldByOutsiders * 400_000n) / l.boughtTotal : 0n;
      const score =
        BigInt(l.outsiders.size) * 900_000_000n +
        BigInt(l.prints) * 12_000_000n +
        (rq > 0n ? (flow(l, state.slot, 11) * 1_200_000n) / rq : 0n) -
        sellPenalty -
        l.creatorBuy / 1250n;
      candidates.push({ l, score, graduation: false });
    } else if (age > 30 && rq >= K.gradReserveFloor && rq <= K.gradReserveCeil) {
      const fresh = freshFaces(l, state.slot, K.gradWindow);
      const net = flow(l, state.slot, K.gradWindow);
      if (fresh < K.gradFreshBuyers || net <= 0n || sellsDominate) continue;
      candidates.push({ l, score: BigInt(fresh) * 900_000_000n + rq / 1250n + net / 1250n, graduation: true });
    } else if (age > K.youngSlots && rq < K.gradReserveFloor) {
      l.dead = true; // neither newborn nor near graduation: never revisited
    }
  }
  candidates.sort((a, b) => (a.score === b.score ? 0 : a.score > b.score ? -1 : 1));

  let open = state.committedPositionCount();
  for (const { l, graduation } of candidates) {
    if (orders.length >= orderCap) break;
    if (open >= state.hello.caps.max_open_positions) break;
    if (tryBuy(l, scaled(graduation ? K.gradProbe : K.probe, scale))) open += 1;
  }

  // ---- floor probes until 20 distinct mints have round-tripped
  const armed = firstSeenTime !== null && latestTime - firstSeenTime >= K.floorArmSeconds;
  if (
    armed &&
    floorMint === null &&
    finishedRoundTrips.size < K.mintTarget &&
    floorStarts < K.floorMaxStarts &&
    state.slot - lastFloorSlot >= K.floorCooldownSlots &&
    !orders.some((o) => o.side === 'buy') &&
    state.committedPositionCount() < state.hello.caps.max_open_positions &&
    orders.length < orderCap
  ) {
    let bestMint: Pubkey | null = null;
    let bestRq = 0n;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || floorTried.has(mint)) continue;
      if (state.positions.has(mint) || orderPending(state, mint, 'buy')) continue;
      if (curve.real_quote_reserves < K.floorReserveFloor) continue;
      if (state.slot - curve.reserves_slot > 11) continue;
      const l = launches.get(mint);
      if (l !== undefined && state.slot - l.bornSlot <= K.youngSlots) continue;
      if (curve.real_quote_reserves > bestRq) {
        bestRq = curve.real_quote_reserves;
        bestMint = mint;
      }
    }
    if (bestMint !== null) {
      const l = launches.get(bestMint);
      if (l !== undefined && free >= K.floorSize + tx * 2n && tryBuy(l, K.floorSize)) {
        floorTried.add(bestMint);
        floorMint = bestMint;
        floorFilledSlot = -1;
        floorStarts += 1;
        lastFloorSlot = state.slot;
      }
    }
  }

  return orders;
}

await runBot({
  onBatch: decide,
  onDone: (state, done) => {
    console.error(`done: ${done.reason}, final cash ${state.cash} lamports, round trips ${finishedRoundTrips.size}`);
  },
});
