// Split Bank, Steeper Ladder — Dec 17 Pump.fun paper sprint.
//
// The replay hands this bot a stream of Pump.fun launches and trades,
// ten paper SOL, and a six-hour window. Fills land two slots after an
// order is sent, so every decision below is made knowing the tape will
// have moved before execution. Ranking is by net PnL; the guardrails
// ask for round trips on at least twenty distinct mints and keep the
// drawdown ceiling at fifty percent.
//
// Trading idea, in one breath: most launches fade almost immediately,
// while a small minority stair-step upward on genuinely fresh demand
// before eventually giving the move back. So the bot only ever pays a
// small probe for an unproven name. Real size arrives in three rising
// steps, and each step must be earned by a further climb since the
// previous fill reference plus non-negative recent flow. Winners are
// not sold in one motion: half is banked at the first target, half of
// what remains at the second, and the leftover runner is allowed a
// wide trail up to a hard cap. A per-coin cumulative ceiling stops any
// single mint from dominating the book, and ticket sizes breathe with
// equity so freed cash compounds into later cohorts instead of sitting
// idle. Deep-curve names near graduation get their own small ticket
// when fresh buyers are still arriving, and one disciplined dip add is
// permitted on deep curves that pull back while demand persists.
//
// Everything is deterministic. Wall-clock time, environment variables
// and randomness are never consulted; the only clock is block time
// carried by the events, which makes repeated graded runs identical.

import {
  BPS,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;
const toLamports = (solAmount: number): bigint =>
  BigInt(Math.round(solAmount * 1_000_000_000));

// ------------------------------------------------------------------ tuning

const CFG = {
  // Admission window for a newborn launch.
  newbornAgeSlots: 3,
  newbornMinPrints: 3,
  newbornMaxOutsiders: 2,
  newbornReserveMin: toLamports(1),
  newbornReserveMax: toLamports(29),
  creatorBuyCeiling: toLamports(2.35),

  // Near-graduation names: old, deep, and still attracting buyers.
  gradAgeSlots: 30,
  gradReserveMin: toLamports(59),
  gradReserveMax: toLamports(82),
  gradFreshBuyers: 5,
  gradLookbackSlots: 25,
  gradTicket: toLamports(0.029),

  // Probe and the three strength adds that follow it.
  probeTicket: toLamports(0.048),
  minimumTicket: toLamports(0.01),
  ladderTickets: [toLamports(0.085), toLamports(0.115), toLamports(0.135)],
  ladderClimbsBps: [275, 600, 1150],
  ladderCooldownSlots: 2,
  perCoinCeiling: toLamports(0.36),

  // The single permitted dip add.
  dipTicket: toLamports(0.048),
  dipPullbackBps: 650,
  dipReserveMin: toLamports(9),
  dipFreshBuyers: 3,

  // Two bank slices, then the runner.
  firstBankBps: 3800,
  secondBankBps: 8500,
  bankFractionBps: 5000n,
  runnerCapBps: 12500,

  // Protective exits.
  shallowStopBps: 725,
  deepStopBps: 1250,
  trailArmBps: 450,
  trailBeforeBankBps: 1250,
  trailAfterBankBps: 1900,
  maxHoldSlots: 58,

  // Guardrail coverage probes.
  floorTicket: toLamports(0.0115),
  floorReserveMin: toLamports(5),
  floorArmAfterSeconds: 1650,
  floorCooldownSlots: 19,
  floorMaxAttempts: 31,
  distinctMintTarget: 20,
};

// Bonding-curve fee assumption: protocol plus creator fallback rates.
const CURVE_FEE_BPS = 125n;

// ------------------------------------------------------------------- state

type TapePrint = {
  slot: number;
  isBuy: boolean;
  lamports: bigint;
  trader: Pubkey;
};

type Coin = {
  mint: Pubkey;
  bornAtSlot: number;
  creator: Pubkey;
  creatorInitialBuy: bigint;
  creatorHasSold: boolean;
  printCount: number;
  outsideBuyers: Set<Pubkey>;
  totalBuyLamports: bigint;
  outsiderSellLamports: bigint;
  recentTape: TapePrint[];
  buysPlaced: number;
  cumulativeSpend: bigint;
  ladderStep: number;
  dipUsed: boolean;
  referenceQuote: bigint;
  referenceToken: bigint;
  lastBuySlot: number;
  retired: boolean;
  curveComplete: boolean;
};

type PositionNote = {
  openedAtSlot: number;
  feesLamports: bigint;
  bestExitValue: bigint;
  banksTaken: number;
  creatorSoldBeforeOpen: boolean;
};

const coins = new Map<Pubkey, Coin>();
const notes = new Map<Pubkey, PositionNote>();
const sellOrdersOut = new Set<Pubkey>();
const mintsEverBought = new Set<Pubkey>();
const mintsRoundTripped = new Set<Pubkey>();
const floorMintsAttempted = new Set<Pubkey>();

let activeFloorMint: Pubkey | null = null;
let activeFloorFillSlot = -1;
let floorAttempts = 0;
let lastFloorAttemptSlot = -1_000_000;
let earliestBlockTime: number | null = null;
let newestBlockTime = 0;

// ----------------------------------------------------------------- pricing

// What a sale of `tokens` would net against reserves (quote, token),
// after the curve fee is taken out of the gross proceeds.
function netSaleProceeds(tokens: bigint, quote: bigint, token: bigint): bigint {
  if (tokens <= 0n || token <= 0n) return 0n;
  const gross = (tokens * quote) / (token + tokens);
  const fee = (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
  return gross - fee;
}

// Cross-multiplied price comparison, avoiding any floating point:
// is quoteNow/tokenNow at least `bps` above quoteThen/tokenThen?
function priceClimbedBy(
  quoteNow: bigint,
  tokenNow: bigint,
  quoteThen: bigint,
  tokenThen: bigint,
  bps: number,
): boolean {
  const scaledNow = quoteNow * tokenThen * (BPS + BigInt(bps));
  const scaledThen = quoteThen * tokenNow * BPS;
  return scaledNow >= scaledThen;
}

function hasPendingOrder(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.mint === mint && pending.order.side === side) return true;
  }
  return false;
}

// Signed lamport flow across the trailing window: buys add, sells subtract.
function recentNetFlow(coin: Coin, currentSlot: number, windowSlots: number): bigint {
  let net = 0n;
  for (const print of coin.recentTape) {
    if (print.slot <= currentSlot - windowSlots) continue;
    net += print.isBuy ? print.lamports : -print.lamports;
  }
  return net;
}

// How many distinct non-creator wallets bought inside the window.
function recentFreshBuyers(coin: Coin, currentSlot: number, windowSlots: number): number {
  const wallets = new Set<Pubkey>();
  for (const print of coin.recentTape) {
    const inWindow = print.slot > currentSlot - windowSlots;
    if (print.isBuy && inWindow && print.trader !== coin.creator) {
      wallets.add(print.trader);
    }
  }
  return wallets.size;
}

// Ticket sizes follow equity (free cash plus open cost basis), but the
// multiplier is fenced so a hot or cold streak cannot distort sizing.
function equityMultiplierBps(state: BotState): bigint {
  let equity = state.freeCashLamports();
  for (const position of state.positions.values()) {
    equity += position.cost_lamports;
  }
  const unclamped = (equity * BPS) / (10n * LAMPORTS);
  if (unclamped < 7800n) return 7800n;
  if (unclamped > 14500n) return 14500n;
  return unclamped;
}

const applyMultiplier = (base: bigint, multiplierBps: bigint): bigint =>
  (base * multiplierBps) / BPS;

// Room left under the cumulative per-coin ceiling. Banking a winner
// deliberately does not reopen room to reload the same mint.
function ceilingRoom(coin: Coin, multiplierBps: bigint): bigint {
  const ceiling = applyMultiplier(CFG.perCoinCeiling, multiplierBps);
  return coin.cumulativeSpend >= ceiling ? 0n : ceiling - coin.cumulativeSpend;
}

const smallerOf = (a: bigint, b: bigint): bigint => (a < b ? a : b);

// -------------------------------------------------------------- event intake

function freshCoin(mint: Pubkey, bornAtSlot: number, creator: Pubkey): Coin {
  return {
    mint,
    bornAtSlot,
    creator,
    creatorInitialBuy: 0n,
    creatorHasSold: false,
    printCount: 0,
    outsideBuyers: new Set(),
    totalBuyLamports: 0n,
    outsiderSellLamports: 0n,
    recentTape: [],
    buysPlaced: 0,
    cumulativeSpend: 0n,
    ladderStep: 0,
    dipUsed: false,
    referenceQuote: 0n,
    referenceToken: 1n,
    lastBuySlot: 0,
    retired: false,
    curveComplete: false,
  };
}

function absorbEvents(batch: Batch): void {
  for (const event of batch.events) {
    if (event.block_time !== null) {
      if (earliestBlockTime === null) earliestBlockTime = event.block_time;
      newestBlockTime = Math.max(newestBlockTime, event.block_time);
    }

    if (event.event === 'CreateEvent') {
      coins.set(event.mint, freshCoin(event.mint, event.slot, event.creator));
      continue;
    }

    const coin = coins.get(event.mint);
    if (coin === undefined) continue;

    if (event.event !== 'TradeEvent') {
      // Curve completion: nothing further can be traded here.
      coin.curveComplete = true;
      coin.retired = true;
      continue;
    }

    const lamports = BigInt(event.sol_amount);
    const fromCreator = event.user === coin.creator;
    coin.printCount += 1;
    coin.recentTape.push({
      slot: event.slot,
      isBuy: event.is_buy,
      lamports,
      trader: event.user,
    });
    if (coin.recentTape.length > 400) {
      coin.recentTape.splice(0, coin.recentTape.length - 400);
    }

    if (event.is_buy) {
      coin.totalBuyLamports += lamports;
      if (fromCreator && event.slot === coin.bornAtSlot) {
        coin.creatorInitialBuy += lamports;
      } else if (!fromCreator) {
        coin.outsideBuyers.add(event.user);
      }
    } else if (fromCreator) {
      coin.creatorHasSold = true;
    } else {
      coin.outsiderSellLamports += lamports;
    }
  }
}

function absorbFills(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.client_id.startsWith('_')) {
      // The harness closed this itself (completion, flatten, writeoff).
      if (fill.side === 'sell' && mintsEverBought.has(fill.mint)) {
        mintsRoundTripped.add(fill.mint);
      }
      notes.delete(fill.mint);
      sellOrdersOut.delete(fill.mint);
      if (activeFloorMint === fill.mint) activeFloorMint = null;
      continue;
    }

    const note = notes.get(fill.mint);
    if (note !== undefined && fill.status !== 'rejected') {
      note.feesLamports += BigInt(fill.tx_fee_lamports);
    }

    if (fill.side === 'buy' && fill.status === 'filled') {
      mintsEverBought.add(fill.mint);
      if (note === undefined) {
        notes.set(fill.mint, {
          openedAtSlot: fill.slot,
          feesLamports: BigInt(fill.tx_fee_lamports),
          bestExitValue: 0n,
          banksTaken: 0,
          creatorSoldBeforeOpen: coins.get(fill.mint)?.creatorHasSold ?? false,
        });
      }
      if (activeFloorMint === fill.mint) activeFloorFillSlot = fill.slot;
    }

    if (fill.side === 'sell' && fill.status === 'filled' && mintsEverBought.has(fill.mint)) {
      mintsRoundTripped.add(fill.mint);
    }
  }

  // A sell that is no longer pending has resolved one way or another.
  for (const mint of [...sellOrdersOut]) {
    if (!hasPendingOrder(state, mint, 'sell')) sellOrdersOut.delete(mint);
  }

  // Forget bookkeeping for positions that are fully gone.
  for (const mint of [...notes.keys()]) {
    const stillHeld = state.positions.has(mint);
    const sellOutstanding = sellOrdersOut.has(mint);
    const buyOutstanding = hasPendingOrder(state, mint, 'buy');
    if (!stillHeld && !sellOutstanding && !buyOutstanding) notes.delete(mint);
  }
}

// ---------------------------------------------------------------- decisions

function decideOrders(state: BotState, batch: Batch): OrderInput[] {
  absorbEvents(batch);
  absorbFills(state, batch);

  const orders: OrderInput[] = [];
  const orderLimit = state.hello.caps.max_orders_per_batch;
  const txFee = state.txFeeLamports();
  const multiplier = equityMultiplierBps(state);

  const markByMint = new Map<Pubkey, { quote: bigint; token: bigint }>();
  for (const mark of batch.marks) {
    markByMint.set(mark.mint, {
      quote: BigInt(mark.virtual_quote_reserves),
      token: BigInt(mark.virtual_token_reserves),
    });
  }
  const reservesFor = (mint: Pubkey) => {
    const mark = markByMint.get(mint);
    if (mark !== undefined) return mark;
    const curve = state.curves.get(mint);
    if (curve === undefined) return undefined;
    return { quote: curve.virtual_quote_reserves, token: curve.virtual_token_reserves };
  };
  const queueSell = (mint: Pubkey, tokenAmount: bigint): void => {
    orders.push({ side: 'sell', mint, token_amount: tokenAmount, max_slippage_bps: 10000 });
    sellOrdersOut.add(mint);
  };

  // Guardrail probes are closed on the first batch after they fill;
  // they exist for mint coverage, not for profit.
  if (activeFloorMint !== null && activeFloorFillSlot >= 0) {
    const floorPosition = state.positions.get(activeFloorMint);
    const sellAlreadyOut =
      sellOrdersOut.has(activeFloorMint) || hasPendingOrder(state, activeFloorMint, 'sell');
    if (floorPosition !== undefined && !sellAlreadyOut) {
      queueSell(activeFloorMint, floorPosition.token_amount);
      activeFloorMint = null;
      activeFloorFillSlot = -1;
    } else if (floorPosition === undefined && !hasPendingOrder(state, activeFloorMint, 'buy')) {
      activeFloorMint = null;
      activeFloorFillSlot = -1;
    }
  }

  // ---- exits -------------------------------------------------------------
  for (const [mint, position] of state.positions) {
    if (orders.length >= orderLimit) break;
    if (sellOrdersOut.has(mint) || mint === activeFloorMint) continue;

    const coin = coins.get(mint);
    let note = notes.get(mint);
    if (note === undefined) {
      note = {
        openedAtSlot: state.slot,
        feesLamports: txFee,
        bestExitValue: 0n,
        banksTaken: 0,
        creatorSoldBeforeOpen: coin?.creatorHasSold ?? false,
      };
      notes.set(mint, note);
    }

    const reserves = reservesFor(mint);
    if (reserves === undefined) continue;

    const exitValue = netSaleProceeds(position.token_amount, reserves.quote, reserves.token) - txFee;
    const costBasis = position.cost_lamports + note.feesLamports;
    note.bestExitValue = exitValue > note.bestExitValue ? exitValue : note.bestExitValue;
    if (costBasis <= 0n) continue;

    const gainBps = ((exitValue - costBasis) * BPS) / costBasis;
    const realReserve = state.curves.get(mint)?.real_quote_reserves ?? 0n;
    const deepCurve = realReserve >= CFG.dipReserveMin;
    const creatorDumped =
      coin !== undefined && coin.creatorHasSold && !note.creatorSoldBeforeOpen;
    const heldTooLong = state.slot - note.openedAtSlot >= CFG.maxHoldSlots;
    const stopBps = deepCurve ? CFG.deepStopBps : CFG.shallowStopBps;
    const stoppedOut = gainBps <= -BigInt(stopBps);
    const trailWidthBps = note.banksTaken > 0 ? CFG.trailAfterBankBps : CFG.trailBeforeBankBps;
    const trailArmed = note.bestExitValue * BPS >= costBasis * (BPS + BigInt(CFG.trailArmBps));
    const trailBroken = exitValue * BPS <= note.bestExitValue * (BPS - BigInt(trailWidthBps));
    const runnerCapped = gainBps >= BigInt(CFG.runnerCapBps);

    // Bank half at the first target and half of the remainder at the
    // second, unless a hard-exit condition is already in force.
    const nextBankBps =
      note.banksTaken === 0 ? CFG.firstBankBps : note.banksTaken === 1 ? CFG.secondBankBps : null;
    if (
      nextBankBps !== null &&
      gainBps >= BigInt(nextBankBps) &&
      !creatorDumped &&
      !heldTooLong
    ) {
      const bankTokens = (position.token_amount * CFG.bankFractionBps) / BPS;
      if (bankTokens > 0n && bankTokens < position.token_amount) {
        queueSell(mint, bankTokens);
        note.banksTaken += 1;
        continue;
      }
    }

    if (creatorDumped || heldTooLong || stoppedOut || (trailArmed && trailBroken) || runnerCapped) {
      queueSell(mint, position.token_amount);
      if (coin !== undefined) coin.retired = true;
    }
  }

  // ---- buying plumbing ----------------------------------------------------
  let spendable = state.freeCashLamports() - txFee * BigInt(orders.length);
  const placeBuy = (coin: Coin, desired: bigint): boolean => {
    const curve = state.curves.get(coin.mint);
    if (curve === undefined || curve.complete) return false;
    const amount = smallerOf(desired, state.maxBuyLamports(coin.mint));
    if (amount < CFG.minimumTicket) return false;
    if (spendable < amount + txFee * 2n) return false;

    orders.push({ side: 'buy', mint: coin.mint, quote_lamports: amount, max_slippage_bps: 10000 });
    spendable -= amount + txFee;
    coin.buysPlaced += 1;
    coin.cumulativeSpend += amount;
    coin.referenceQuote = curve.virtual_quote_reserves;
    coin.referenceToken = curve.virtual_token_reserves;
    coin.lastBuySlot = state.slot;
    return true;
  };

  // ---- adding to proven names ---------------------------------------------
  for (const coin of coins.values()) {
    if (orders.length >= orderLimit) break;
    if (coin.retired || coin.curveComplete || coin.buysPlaced === 0) continue;

    const position = state.positions.get(coin.mint);
    if (position === undefined) continue;
    if (sellOrdersOut.has(coin.mint) || hasPendingOrder(state, coin.mint, 'buy')) continue;
    if (coin.creatorHasSold) continue;
    if (state.slot - coin.lastBuySlot < CFG.ladderCooldownSlots) continue;

    const curve = state.curves.get(coin.mint);
    if (curve === undefined || curve.complete) continue;
    const reserves = reservesFor(coin.mint);
    if (reserves === undefined) continue;

    const room = ceilingRoom(coin, multiplier);
    if (room < CFG.minimumTicket) continue;

    // Strength first: the next ladder step needs a fresh climb measured
    // from the last buy's reference price, with flow not against us.
    const step = coin.ladderStep;
    if (step < CFG.ladderTickets.length) {
      const climbedEnough = priceClimbedBy(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        coin.referenceQuote,
        coin.referenceToken,
        CFG.ladderClimbsBps[step]!,
      );
      if (climbedEnough && recentNetFlow(coin, state.slot, 11) >= 0n) {
        const ticket = smallerOf(applyMultiplier(CFG.ladderTickets[step]!, multiplier), room);
        if (placeBuy(coin, ticket)) coin.ladderStep += 1;
        continue;
      }
    }

    // Otherwise, a single dip add: deep curve, real pullback, and fresh
    // buyers still showing up with positive net flow behind them.
    if (!coin.dipUsed && curve.real_quote_reserves >= CFG.dipReserveMin) {
      const note = notes.get(coin.mint);
      const costBasis = position.cost_lamports + (note?.feesLamports ?? txFee);
      const exitValue =
        netSaleProceeds(position.token_amount, reserves.quote, reserves.token) - txFee;
      const gainBps = costBasis > 0n ? ((exitValue - costBasis) * BPS) / costBasis : 0n;
      const pulledBack = gainBps <= -BigInt(CFG.dipPullbackBps);
      const demandAlive =
        recentFreshBuyers(coin, state.slot, 20) >= CFG.dipFreshBuyers &&
        recentNetFlow(coin, state.slot, 20) > 0n;
      if (pulledBack && demandAlive) {
        const ticket = smallerOf(applyMultiplier(CFG.dipTicket, multiplier), room);
        if (placeBuy(coin, ticket)) coin.dipUsed = true;
      }
    }
  }

  // ---- cohort tournament ---------------------------------------------------
  type Candidate = { coin: Coin; score: bigint; graduation: boolean };
  const candidates: Candidate[] = [];

  for (const coin of coins.values()) {
    if (coin.retired || coin.curveComplete || coin.buysPlaced > 0 || coin.creatorHasSold) {
      continue;
    }
    const curve = state.curves.get(coin.mint);
    if (curve === undefined || curve.complete) continue;

    const realReserve = curve.real_quote_reserves;
    const ageSlots = state.slot - coin.bornAtSlot;
    const sellsDominate =
      coin.totalBuyLamports > 0n && coin.outsiderSellLamports > coin.totalBuyLamports;

    if (ageSlots <= CFG.newbornAgeSlots) {
      if (coin.printCount < CFG.newbornMinPrints) continue;
      if (coin.outsideBuyers.size > CFG.newbornMaxOutsiders) continue;
      if (coin.creatorInitialBuy > CFG.creatorBuyCeiling) continue;
      if (realReserve < CFG.newbornReserveMin || realReserve > CFG.newbornReserveMax) continue;
      if (sellsDominate) continue;

      // Fresh faces dominate the ranking; print count and flow per SOL
      // of reserve refine it, while outsider selling and a heavy creator
      // buy both drag the score down.
      const sellPenalty =
        coin.totalBuyLamports > 0n
          ? (coin.outsiderSellLamports * 400_000n) / coin.totalBuyLamports
          : 0n;
      const flowPerReserve =
        realReserve > 0n ? (recentNetFlow(coin, state.slot, 11) * 1_200_000n) / realReserve : 0n;
      const score =
        BigInt(coin.outsideBuyers.size) * 900_000_000n +
        BigInt(coin.printCount) * 12_000_000n +
        flowPerReserve -
        sellPenalty -
        coin.creatorInitialBuy / 1250n;
      candidates.push({ coin, score, graduation: false });
    } else if (
      ageSlots > CFG.gradAgeSlots &&
      realReserve >= CFG.gradReserveMin &&
      realReserve <= CFG.gradReserveMax
    ) {
      const fresh = recentFreshBuyers(coin, state.slot, CFG.gradLookbackSlots);
      const netFlow = recentNetFlow(coin, state.slot, CFG.gradLookbackSlots);
      if (fresh < CFG.gradFreshBuyers || netFlow <= 0n || sellsDominate) continue;
      const score = BigInt(fresh) * 900_000_000n + realReserve / 1250n + netFlow / 1250n;
      candidates.push({ coin, score, graduation: true });
    } else if (ageSlots > CFG.newbornAgeSlots && realReserve < CFG.gradReserveMin) {
      // Too old to be a newborn, too shallow to graduate: never revisited.
      coin.retired = true;
    }
  }

  candidates.sort((a, b) => (a.score === b.score ? 0 : a.score > b.score ? -1 : 1));

  let committed = state.committedPositionCount();
  for (const candidate of candidates) {
    if (orders.length >= orderLimit) break;
    if (committed >= state.hello.caps.max_open_positions) break;
    const baseTicket = candidate.graduation ? CFG.gradTicket : CFG.probeTicket;
    if (placeBuy(candidate.coin, applyMultiplier(baseTicket, multiplier))) {
      committed += 1;
    }
  }

  // ---- guardrail coverage ---------------------------------------------------
  const floorArmed =
    earliestBlockTime !== null && newestBlockTime - earliestBlockTime >= CFG.floorArmAfterSeconds;
  const floorWanted =
    floorArmed &&
    activeFloorMint === null &&
    mintsRoundTripped.size < CFG.distinctMintTarget &&
    floorAttempts < CFG.floorMaxAttempts &&
    state.slot - lastFloorAttemptSlot >= CFG.floorCooldownSlots &&
    !orders.some((order) => order.side === 'buy') &&
    state.committedPositionCount() < state.hello.caps.max_open_positions &&
    orders.length < orderLimit;

  if (floorWanted) {
    // Deepest recently-marked curve we have not already used for coverage.
    let chosenMint: Pubkey | null = null;
    let chosenReserve = 0n;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || floorMintsAttempted.has(mint)) continue;
      if (state.positions.has(mint) || hasPendingOrder(state, mint, 'buy')) continue;
      if (curve.real_quote_reserves < CFG.floorReserveMin) continue;
      if (state.slot - curve.reserves_slot > 11) continue;
      const coin = coins.get(mint);
      if (coin !== undefined && state.slot - coin.bornAtSlot <= CFG.newbornAgeSlots) continue;
      if (curve.real_quote_reserves > chosenReserve) {
        chosenReserve = curve.real_quote_reserves;
        chosenMint = mint;
      }
    }

    if (chosenMint !== null) {
      const coin = coins.get(chosenMint);
      if (coin !== undefined && spendable >= CFG.floorTicket + txFee * 2n) {
        if (placeBuy(coin, CFG.floorTicket)) {
          floorMintsAttempted.add(chosenMint);
          activeFloorMint = chosenMint;
          activeFloorFillSlot = -1;
          floorAttempts += 1;
          lastFloorAttemptSlot = state.slot;
        }
      }
    }
  }

  return orders;
}

await runBot({
  onBatch: decideOrders,
  onDone: (state, done) => {
    console.error(
      `finished (${done.reason}); final cash ${state.cash} lamports; ` +
        `distinct mints round-tripped: ${mintsRoundTripped.size}`,
    );
  },
});
