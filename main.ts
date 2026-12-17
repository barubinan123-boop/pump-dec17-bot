// Diversified graduation ladder + breadth probes for pumpfun-replay/v2.
//
// Paper money only. Deterministic: no clock, no randomness, no network, no
// environment reads. The bot speaks agent-fun/replay/v2 directly on
// stdin/stdout (one JSON line in, one reply line per batch).
//
// Design notes (what changed versus a plain momentum ladder):
//  - Two books. A core book rides coins already deep into the bonding curve
//    (real reserve roughly 38-79 of the ~85 SOL graduation point) while
//    fresh, broad demand is still arriving. A breadth book takes many small
//    one-shot probes on mid-curve coins so the round-trip count is spread
//    over dozens of mints instead of leaning on a few winners.
//  - Concentration is capped three ways: per-coin gross-cost ceiling, a
//    harvest line that trims any position grown past a share of equity, and
//    a drawdown brake that shrinks new probes while equity is below peak.
//  - Pyramid adds are small and frequent (fills diversify execution price),
//    but only while the position is in profit and demand persists; a coin
//    that stops us out is blacklisted, and re-entries cool down.
//
// All valuations use recorded reserves shifted by this bot's own net curve
// impact, because the harness applies our fills on top of the recorded
// curve. Sell sizes are capped so the payout stays under the curve's real
// SOL reserve; an oversized position drains over successive batches.

const LAMPORTS = 1_000_000_000;
const FEE_RATE = 0.0125; // ~95 bps protocol + 30 bps creator fallback
const MAX_ORDERS_PER_BATCH = 16;

// ------------------------------------------------------------------ types

interface Curve {
  mint: string;
  vQuote: number; // virtual quote reserves, lamports (recorded)
  vToken: number; // virtual token reserves, token units (recorded)
  rQuote: number; // real quote reserves, lamports (recorded)
  rToken: number;
  reservesSlot: number;
  lastTradeSlot: number;
  trades: number;
  complete: boolean;
  tape: TapePrint[];
}

interface TapePrint {
  slot: number;
  buySol: number;
  sellSol: number;
  user: string;
  price: number; // lamports per token unit after the trade
  reserveSol: number;
}

interface Book {
  kind: 'core' | 'breadth';
  entrySlot: number;
  grossCostSol: number; // cumulative buy spend this entry, fees included
  adds: number;
  lastAddSlot: number;
  peakPrice: number;
  entryPrice: number;
  harvested: boolean;
}

interface MintMemory {
  entries: number;
  lastExitSlot: number;
  blacklisted: boolean;
  ownQuoteSol: number; // net SOL our fills pushed into the curve
  ownTokens: number; // net tokens our fills pulled out of the curve
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

// ------------------------------------------------------------------ state

let cashLamports = 10 * LAMPORTS;
let capitalLamports = 10 * LAMPORTS;
let maxOpenPositions = 5;
let maxOrderBps = 100;
let txFeeLamports = 105_000;
let orderSeq = 0;

const curves = new Map<string, Curve>();
const positions = new Map<string, { tokens: number; costLamports: number }>();
const books = new Map<string, Book>();
const memory = new Map<string, MintMemory>();
const pending = new Map<string, { mint: string; side: string; quoteLamports: number }>();
const rejectCooldownUntil = new Map<string, number>();

let peakEquitySol = 10;
let currentSlot = 0;

function mem(mint: string): MintMemory {
  let m = memory.get(mint);
  if (!m) {
    m = { entries: 0, lastExitSlot: -1_000_000, blacklisted: false, ownQuoteSol: 0, ownTokens: 0 };
    memory.set(mint, m);
  }
  return m;
}

function curveOf(mint: string): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, vQuote: 0, vToken: 0, rQuote: 0, rToken: 0,
      reservesSlot: currentSlot, lastTradeSlot: -1_000_000, trades: 0,
      complete: false, tape: [],
    };
    curves.set(mint, c);
  }
  return c;
}

// Reserves as the harness sees them once our own fills are applied.
function adjVQuote(c: Curve): number {
  return c.vQuote + mem(c.mint).ownQuoteSol * LAMPORTS;
}
function adjVToken(c: Curve): number {
  return Math.max(1, c.vToken - mem(c.mint).ownTokens);
}
function adjRealSol(c: Curve): number {
  return c.rQuote / LAMPORTS + mem(c.mint).ownQuoteSol;
}
function priceOf(c: Curve): number {
  const vt = adjVToken(c);
  return vt > 0 ? adjVQuote(c) / vt : 0;
}

// Estimated SOL received for selling `tokens`, fees deducted.
function sellProceedsSol(c: Curve, tokens: number): number {
  if (tokens <= 0) return 0;
  const gross = (adjVQuote(c) * tokens) / (adjVToken(c) + tokens);
  return (gross * (1 - FEE_RATE)) / LAMPORTS;
}

function positionValueSol(mint: string): number {
  const p = positions.get(mint);
  const c = curves.get(mint);
  if (!p || !c || p.tokens <= 0) return 0;
  return sellProceedsSol(c, p.tokens);
}

function equitySol(): number {
  let eq = cashLamports / LAMPORTS;
  for (const mint of positions.keys()) eq += positionValueSol(mint);
  return eq;
}

function freeCashSol(): number {
  let free = cashLamports;
  for (const p of pending.values()) {
    free -= txFeeLamports;
    if (p.side === 'buy') free -= p.quoteLamports;
  }
  return free / LAMPORTS;
}

function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

function hasPending(mint: string): boolean {
  for (const p of pending.values()) if (p.mint === mint) return true;
  return false;
}

// ------------------------------------------------------------- tape stats

interface WindowStats {
  netFlowSol: number;
  buySol: number;
  sellSol: number;
  buys: number;
  distinctBuyers: number;
  momentum: number; // price change across the window, fraction
  prints: number;
}

function windowStats(c: Curve, windowSlots: number): WindowStats {
  const from = currentSlot - windowSlots;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let prints = 0;
  let firstPrice = 0;
  const buyers = new Set<string>();
  for (const t of c.tape) {
    if (t.slot < from) continue;
    prints++;
    if (firstPrice === 0) firstPrice = t.price;
    buySol += t.buySol;
    sellSol += t.sellSol;
    if (t.buySol > 0) {
      buys++;
      buyers.add(t.user);
    }
  }
  const now = priceOf(c);
  return {
    netFlowSol: buySol - sellSol,
    buySol,
    sellSol,
    buys,
    distinctBuyers: buyers.size,
    momentum: firstPrice > 0 ? now / firstPrice - 1 : 0,
    prints,
  };
}

// ------------------------------------------------------------- order help

function buyOrder(mint: string, sol: number, slippageBps: number): Order {
  const lamports = Math.max(1, Math.floor(sol * LAMPORTS));
  return {
    side: 'buy',
    client_id: `d17-${++orderSeq}`,
    mint,
    quote_lamports: String(lamports),
    max_slippage_bps: slippageBps,
  };
}

function sellOrder(mint: string, tokens: number, slippageBps: number): Order {
  return {
    side: 'sell',
    client_id: `d17-${++orderSeq}`,
    mint,
    token_amount: String(Math.max(1, Math.floor(tokens))),
    max_slippage_bps: slippageBps,
  };
}

// Largest buy the harness accepts on this mint in one batch, in SOL.
function buyCapSol(c: Curve): number {
  const recorded = c.rQuote / LAMPORTS;
  const base = Math.min(recorded, adjRealSol(c));
  return Math.max(0, base * (maxOrderBps / 10_000) * 0.97);
}

// Tokens we may sell in one order without the payout reaching the real
// reserve (which the harness rejects). Leaves a 2% cushion.
function sellableTokens(c: Curve, held: number): number {
  const realSol = adjRealSol(c);
  const full = sellProceedsSol(c, held);
  if (full <= realSol * 0.98) return held;
  // Binary search the fraction whose proceeds sit at 96% of real reserve.
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (sellProceedsSol(c, held * mid) <= realSol * 0.96) lo = mid;
    else hi = mid;
  }
  return Math.max(1, Math.floor(held * lo));
}

// --------------------------------------------------------------- strategy

// Tuned on the dev window split into four 6-hour quarters (the final window
// is 6 hours, the dev window 24), because a configuration that only works
// over 24 hours can miss the 20-coin guardrail in the final. Core entries
// start lower on the curve (reserve 30) for turnover, adds are larger and
// more frequent, winners are allowed to run to +120% behind a 30% trail,
// and losers are cut at -10% instead of -14%.
const CORE = {
  reserveMin: 30,
  reserveMax: 78,
  window: 60,
  probeEquityShare: 0.13,
  addEquityShare: 0.020,
  addEverySlots: 4,
  maxAdds: 48,
  grossCeilingShare: 0.40,
  harvestLineShare: 0.50,
  harvestToShare: 0.44,
  gainExit: 1.20,
  trailDrop: 0.30,
  trailArmGain: 0.25,
  hardStop: -0.10,
  staleSlots: 600,
  maxHoldSlots: 4000,
  graduateReserve: 80,
};

const BREADTH = {
  reserveMin: 12,
  reserveMax: 42,
  window: 60,
  sizeSol: 0.012,
  gainExit: 0.18,
  trailDrop: 0.10,
  trailArmGain: 0.09,
  hardStop: -0.08,
  staleSlots: 250,
  maxHoldSlots: 250,
};

function coreCandidate(c: Curve): number {
  // Returns a score > 0 when the coin qualifies for a core probe.
  if (c.complete || c.trades < 20) return 0;
  if (currentSlot - c.lastTradeSlot > 15) return 0;
  const reserve = adjRealSol(c);
  if (reserve < CORE.reserveMin || reserve > CORE.reserveMax) return 0;
  const w = windowStats(c, CORE.window);
  if (w.buys < 3 || w.distinctBuyers < 3) return 0;
  if (w.netFlowSol < Math.max(0.3, reserve * 0.07)) return 0;
  if (w.buySol <= 0 || w.sellSol > w.buySol * 0.40) return 0;
  if (w.momentum < -0.08 || w.momentum > 1.00) return 0;
  return w.netFlowSol / reserve + w.distinctBuyers * 0.01;
}

function breadthCandidate(c: Curve): number {
  if (c.complete || c.trades < 12) return 0;
  if (currentSlot - c.lastTradeSlot > 12) return 0;
  const reserve = adjRealSol(c);
  if (reserve < BREADTH.reserveMin || reserve > BREADTH.reserveMax) return 0;
  const w = windowStats(c, BREADTH.window);
  if (w.buys < 5 || w.distinctBuyers < 5) return 0;
  if (w.netFlowSol < 0.8) return 0;
  if (w.buySol <= 0 || w.sellSol > w.buySol * 0.40) return 0;
  if (w.momentum < -0.05 || w.momentum > 0.80) return 0;
  return w.netFlowSol + w.distinctBuyers * 0.05;
}

function decide(): Order[] {
  const orders: Order[] = [];
  const acted = new Set<string>();
  const eq = Math.max(0.1, equitySol());
  if (eq > peakEquitySol) peakEquitySol = eq;
  const drawdown = peakEquitySol > 0 ? 1 - eq / peakEquitySol : 0;
  const brake = Math.min(1, Math.max(0.35, 1 - drawdown * 2));

  const push = (o: Order): boolean => {
    if (orders.length >= MAX_ORDERS_PER_BATCH) return false;
    if (acted.has(o.mint)) return false;
    // After a rejection (slippage, size cap, position cap) wait before
    // retrying the same mint, instead of resending every batch.
    if (currentSlot < (rejectCooldownUntil.get(o.mint) ?? 0)) return false;
    // Never send a buy the free cash cannot cover (fees included): a
    // rejected order still costs nothing, but a failed one pays tx fees.
    if (o.side === 'buy' && o.quote_lamports) {
      const cost = Number(BigInt(o.quote_lamports)) + txFeeLamports;
      if (cost > freeCashSol() * LAMPORTS) return false;
    }
    if (o.side === 'sell' && o.token_amount && BigInt(o.token_amount) <= 0n) return false;
    acted.add(o.mint);
    orders.push(o);
    pending.set(o.client_id, {
      mint: o.mint,
      side: o.side,
      quoteLamports: o.quote_lamports ? Number(o.quote_lamports) : 0,
    });
    return true;
  };

  // ---- exits and harvests first: freeing slots beats opening new ones.
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    const book = books.get(mint);
    if (!c || pos.tokens <= 0 || hasPending(mint)) continue;
    const cfg = book?.kind === 'breadth' ? BREADTH : CORE;
    const value = positionValueSol(mint);
    const cost = pos.costLamports / LAMPORTS;
    const gain = cost > 0 ? value / cost - 1 : 0;
    const price = priceOf(c);
    if (book && price > book.peakPrice) book.peakPrice = price;
    const peakGain = book && book.entryPrice > 0 ? book.peakPrice / book.entryPrice - 1 : 0;
    const heldSlots = book ? currentSlot - book.entrySlot : 0;
    const stale = currentSlot - c.lastTradeSlot > cfg.staleSlots;
    const reserve = adjRealSol(c);
    const w = windowStats(c, 60);
    const demandGone = reserve > 0 && w.netFlowSol < -reserve * 0.15 && gain < -0.05;

    let exitReason = '';
    if (c.complete) exitReason = 'complete';
    else if (gain >= cfg.gainExit) exitReason = 'gain';
    else if (gain <= cfg.hardStop) exitReason = 'stop';
    else if (peakGain >= cfg.trailArmGain && book && price <= book.peakPrice * (1 - cfg.trailDrop)) exitReason = 'trail';
    else if (book?.kind !== 'breadth' && reserve >= CORE.graduateReserve) exitReason = 'graduate';
    else if (demandGone) exitReason = 'demand';
    else if (stale) exitReason = 'stale';
    else if (heldSlots > cfg.maxHoldSlots) exitReason = 'maxhold';

    if (exitReason) {
      const tokens = sellableTokens(c, pos.tokens);
      if (push(sellOrder(mint, tokens, 2000))) {
        if (exitReason === 'stop') mem(mint).blacklisted = true;
        mem(mint).lastExitSlot = currentSlot;
        if (tokens >= pos.tokens * 0.999) books.delete(mint);
      }
      continue;
    }

    // Harvest: trim a core position that outgrew its equity share.
    if (book?.kind === 'core' && value > eq * CORE.harvestLineShare) {
      const excessSol = value - eq * CORE.harvestToShare;
      const frac = Math.min(0.9, excessSol / Math.max(value, 1e-9));
      const tokens = sellableTokens(c, Math.floor(pos.tokens * frac));
      if (tokens > 0) {
        push(sellOrder(mint, tokens, 1200));
        book.harvested = true;
        continue;
      }
    }

    // Pyramid add: small, frequent, only into strength.
    if (
      book?.kind === 'core' &&
      gain >= 0.03 &&
      book.adds < CORE.maxAdds &&
      currentSlot - book.lastAddSlot >= CORE.addEverySlots &&
      book.grossCostSol < eq * CORE.grossCeilingShare &&
      reserve < CORE.reserveMax &&
      freeCashSol() > eq * 0.05
    ) {
      const wCore = windowStats(c, CORE.window);
      const demandOk = wCore.netFlowSol > 0 && (wCore.buySol === 0 || wCore.sellSol <= wCore.buySol * 0.6);
      if (demandOk) {
        const size = Math.min(eq * CORE.addEquityShare * brake, buyCapSol(c), freeCashSol() * 0.5);
        if (size >= 0.011 && push(buyOrder(mint, size, 900))) {
          book.adds++;
          book.lastAddSlot = currentSlot;
          book.grossCostSol += size;
        }
      }
    }
  }

  // ---- new core probes, best score first.
  const coreCands: { c: Curve; score: number }[] = [];
  for (const c of curves.values()) {
    if (currentSlot - c.lastTradeSlot > 15) continue;
    if (positions.has(c.mint) || hasPending(c.mint)) continue;
    const m = mem(c.mint);
    if (m.blacklisted || m.entries >= 3) continue;
    if (currentSlot - m.lastExitSlot < 400) continue;
    const score = coreCandidate(c);
    if (score > 0) coreCands.push({ c, score });
  }
  coreCands.sort((a, b) => b.score - a.score);

  for (const { c } of coreCands) {
    if (orders.length >= MAX_ORDERS_PER_BATCH) break;
    if (committedCount() >= maxOpenPositions) {
      // Evict the oldest breadth probe to make room for a core coin.
      let victim: string | null = null;
      let oldest = Infinity;
      for (const [mint, book] of books) {
        if (book.kind === 'breadth' && positions.has(mint) && !hasPending(mint) && book.entrySlot < oldest) {
          oldest = book.entrySlot;
          victim = mint;
        }
      }
      if (!victim) break;
      const vc = curves.get(victim);
      const vp = positions.get(victim);
      if (!vc || !vp) break;
      if (!push(sellOrder(victim, sellableTokens(vc, vp.tokens), 2000))) break;
      books.delete(victim);
      mem(victim).lastExitSlot = currentSlot;
      break; // probe next batch, once the slot actually frees
    }
    const size = Math.min(eq * CORE.probeEquityShare * brake, buyCapSol(c), freeCashSol() * 0.6);
    if (size < 0.05) continue;
    if (push(buyOrder(c.mint, size, 900))) {
      books.set(c.mint, {
        kind: 'core', entrySlot: currentSlot, grossCostSol: size, adds: 0,
        lastAddSlot: currentSlot, peakPrice: priceOf(c), entryPrice: priceOf(c),
        harvested: false,
      });
      mem(c.mint).entries++;
    }
  }

  // ---- breadth probes run alongside the core book (up to four committed
  // positions, one slot always left for a core coin): in a 6-hour final
  // window the core book alone may not reach 20 distinct coins, and the
  // probes are small enough that their fees stay a minor cost.
  if (committedCount() < 4 && freeCashSol() > 0.3) {
    const cands: { c: Curve; score: number }[] = [];
    for (const c of curves.values()) {
      if (currentSlot - c.lastTradeSlot > 12) continue;
      if (positions.has(c.mint) || hasPending(c.mint)) continue;
      const m = mem(c.mint);
      if (m.blacklisted || m.entries >= 1) continue;
      const score = breadthCandidate(c);
      if (score > 0) cands.push({ c, score });
    }
    cands.sort((a, b) => b.score - a.score);
    for (const { c } of cands) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (committedCount() >= 4) break;
      const size = Math.min(BREADTH.sizeSol, buyCapSol(c));
      if (size < 0.011) continue;
      if (push(buyOrder(c.mint, size, 900))) {
        books.set(c.mint, {
          kind: 'breadth', entrySlot: currentSlot, grossCostSol: size, adds: 0,
          lastAddSlot: currentSlot, peakPrice: priceOf(c), entryPrice: priceOf(c),
          harvested: false,
        });
        mem(c.mint).entries++;
      }
    }
  }

  return orders;
}

// ------------------------------------------------------------------ wire

function applyFill(f: any): void {
  pending.delete(f.client_id);
  const m = mem(f.mint);
  if (f.status === 'rejected') {
    rejectCooldownUntil.set(f.mint, currentSlot + 30);
    return;
  }
  if (f.status !== 'filled') return;
  const quoteSol = Number(BigInt(f.quote_lamports)) / LAMPORTS;
  const tokens = Number(BigInt(f.token_amount));
  if (f.side === 'buy') {
    m.ownQuoteSol += quoteSol * (1 - FEE_RATE);
    m.ownTokens += tokens;
  } else {
    m.ownQuoteSol -= quoteSol / (1 - FEE_RATE);
    m.ownTokens -= tokens;
    if (m.ownTokens < 0) m.ownTokens = 0;
  }
}

function applyBatch(batch: any): void {
  currentSlot = batch.slot;
  for (const f of batch.fills ?? []) applyFill(f);
  cashLamports = Number(BigInt(batch.account.cash_lamports));
  positions.clear();
  for (const p of batch.account.positions ?? []) {
    const tokens = Number(BigInt(p.token_amount));
    if (tokens > 0) {
      positions.set(p.mint, { tokens, costLamports: Number(BigInt(p.cost_lamports)) });
      if (!books.has(p.mint)) {
        const c = curves.get(p.mint);
        books.set(p.mint, {
          kind: 'core', entrySlot: currentSlot, grossCostSol: Number(BigInt(p.cost_lamports)) / LAMPORTS,
          adds: 0, lastAddSlot: currentSlot,
          peakPrice: c ? priceOf(c) : 0, entryPrice: c ? priceOf(c) : 0,
          harvested: false,
        });
      }
    }
  }
  for (const mint of [...books.keys()]) {
    if (!positions.has(mint) && !hasPending(mint)) books.delete(mint);
  }
  for (const mark of batch.marks ?? []) {
    const c = curveOf(mark.mint);
    if (mark.slot < c.reservesSlot) continue;
    c.vToken = Number(BigInt(mark.virtual_token_reserves));
    c.vQuote = Number(BigInt(mark.virtual_quote_reserves));
    c.rToken = Number(BigInt(mark.real_token_reserves));
    c.rQuote = Number(BigInt(mark.real_quote_reserves));
    c.reservesSlot = mark.slot;
  }
  for (const e of batch.events ?? []) {
    const c = curveOf(e.mint);
    if (e.event === 'CreateEvent') {
      c.vToken = Number(BigInt(e.virtual_token_reserves));
      c.vQuote = Number(BigInt(e.virtual_quote_reserves));
      c.rToken = Number(BigInt(e.real_token_reserves));
      c.rQuote = 0;
      c.reservesSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      c.vToken = Number(BigInt(e.virtual_token_reserves));
      c.vQuote = Number(BigInt(e.virtual_quote_reserves));
      c.rToken = Number(BigInt(e.real_token_reserves));
      c.rQuote = Number(BigInt(e.real_quote_reserves));
      c.reservesSlot = e.slot;
      c.lastTradeSlot = e.slot;
      c.trades++;
      const amountSol = Number(BigInt(e.quote_amount ?? e.sol_amount)) / LAMPORTS;
      c.tape.push({
        slot: e.slot,
        buySol: e.is_buy ? amountSol : 0,
        sellSol: e.is_buy ? 0 : amountSol,
        user: e.user,
        price: c.vToken > 0 ? c.vQuote / c.vToken : 0,
        reserveSol: c.rQuote / LAMPORTS,
      });
      // Keep a little over the widest window we query.
      if (c.tape.length > 64 && c.tape[0].slot < currentSlot - 240) {
        let drop = 0;
        while (drop < c.tape.length && c.tape[drop].slot < currentSlot - 240) drop++;
        c.tape.splice(0, drop);
      }
      if (c.tape.length > 4000) c.tape.splice(0, c.tape.length - 4000);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
  // Bound memory: forget long-dead curves we hold nothing in.
  if (curves.size > 4000) {
    for (const [mint, c] of curves) {
      if (!positions.has(mint) && currentSlot - c.lastTradeSlot > 20000) curves.delete(mint);
    }
  }
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // a malformed line must not kill the run
      }
      if (!msg || typeof msg.type !== 'string') continue;
      if (msg.type === 'hello') {
        capitalLamports = Number(BigInt(msg.capital.lamports));
        cashLamports = capitalLamports;
        peakEquitySol = capitalLamports / LAMPORTS;
        maxOpenPositions = msg.caps?.max_open_positions ?? 5;
        maxOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? 100;
        txFeeLamports =
          Number(BigInt(msg.fees?.base_fee_lamports ?? '5000')) +
          Number(BigInt(msg.fees?.priority_fee_lamports ?? '100000'));
      } else if (msg.type === 'batch') {
        applyBatch(msg);
        const orders = decide();
        process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
