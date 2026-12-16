// Tidy Momentum Scalper — deterministic pump.fun paper-trading strategy.
//
// Protocol: agent-fun/replay/v2. The harness sends one `hello` line, then one
// `batch` line per slot (events, marks, fills, account), and expects exactly
// one reply per batch: { type: "reply", seq, orders }. Orders decided on slot
// s fill at slot s + latency_slots, after curve fees (~1.25% a side) and a
// per-order transaction fee. Capital is 10 SOL, at most 5 open positions,
// and the buys on one mint in one reply may spend at most 1% of that mint's
// real SOL reserve. The guardrails ask for round trips of at least 0.01 SOL
// on at least 20 distinct mints and a maximum drawdown of 50% or less, and
// a prize needs net PnL strictly above holding cash.
//
// Design, in one paragraph: most fresh pump.fun coins die, so this bot only
// buys coins that have already attracted real money and are still rising —
// a real reserve of several SOL, dozens of trades from many distinct
// buyers, buy volume dominating sell volume over the last minute or so,
// and a price that is up over that window but not yet vertical. Stakes are
// small (a few hundredths of a SOL, always inside the 1%-of-reserve cap)
// so no single coin can hurt the account, each mint is traded at most
// once, and every position has a hard exit: take profit, stop loss, a
// trailing stop once it has run, a time stop, and a stale-coin stop.
// Nothing here reads the clock, the environment, or a random source; the
// same batch stream always produces the same orders, byte for byte.

export const LAMPORTS = 1_000_000_000n;

export interface Hello {
  type: 'hello';
  seed: string;
  capital: { lamports: string };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
  };
  latency_slots: number;
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
}

export interface ChainEvent {
  event: 'CreateEvent' | 'TradeEvent' | 'CompleteEvent';
  mint: string;
  slot: number;
  is_buy?: boolean;
  user?: string;
  sol_amount?: string;
  quote_amount?: string;
  virtual_token_reserves?: string;
  virtual_quote_reserves?: string;
  real_token_reserves?: string;
  real_quote_reserves?: string;
}

export interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  slot: number;
  quote_lamports: string;
  token_amount: string;
}

export interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Array<{
    mint: string;
    slot: number;
    virtual_token_reserves: string;
    virtual_quote_reserves: string;
    real_token_reserves: string;
    real_quote_reserves: string;
  }>;
  fills: Fill[];
  account: {
    cash_lamports: string;
    positions: Array<{ mint: string; token_amount: string; cost_lamports: string }>;
  };
}

export type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

// ---- tunables (all deterministic constants) -------------------------------
export const CFG = {
  minReserveSol: 12, // real SOL reserve a coin must already hold
  maxReserveSol: 55, // past this the easy multiple is usually gone
  minTrades: 50, // trades seen on the coin before it can be bought
  maxAgeSlots: 2600, // ~17 minutes: only young coins (slot ~0.4s)
  windowSlots: 150, // momentum lookback, ~60 seconds
  minMomentum: 0.15, // price up at least 15% over the window
  maxMomentum: 0.6, // but not already vertical in one minute
  minBuyShare: 0.70, // buy volume share of window volume
  minBuyers: 15, // distinct buyers in the window
  maxMultiple: 7, // price vs first seen price cap
  stakeSol: 0.06, // base stake; scaled a little by score
  fillerStakeSol: 0.022, // small stake for pace-keeping filler trades
  takeProfit: 0.15, // sell everything at +15% gross: quick scalps beat holds
  stopLoss: -0.08, // sell everything at -8% gross
  trailArm: 0.10, // trailing stop arms after +10%
  trailDrop: 0.05, // ...and fires 5% below the peak
  maxHoldSlots: 250, // ~100 second time stop
  staleSlots: 90, // no trade for ~36s while held: leave
  buySlippageBps: 900,
  sellSlippageBps: 1500,
} as const;

interface TradeTick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface PriceTick {
  slot: number;
  price: number;
}

interface MintState {
  mint: string;
  createdSlot: number | null;
  firstPrice: number;
  price: number;
  reserveSol: number;
  trades: number;
  lastTradeSlot: number;
  complete: boolean;
  ticks: TradeTick[];
  prices: PriceTick[];
}

interface PositionState {
  mint: string;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  tokens: bigint;
  cost: bigint;
  sellPending: boolean;
}

export function priceOf(virtualQuote: string, virtualToken: string): number {
  const q = Number(BigInt(virtualQuote));
  const t = Number(BigInt(virtualToken));
  if (!(t > 0) || !(q >= 0)) return 0;
  return q / t; // lamports per raw token unit
}

/** Gross return of a position at the current curve price, before sell fees. */
export function grossReturn(tokens: bigint, cost: bigint, price: number): number {
  if (cost <= 0n || tokens <= 0n || !(price > 0)) return 0;
  return (Number(tokens) * price) / Number(cost) - 1;
}

export interface WindowStats {
  momentum: number;
  buyShare: number;
  buyers: number;
  volumeSol: number;
  trades: number;
}

/** Momentum / flow statistics over the trailing window ending at `slot`. */
export function windowStats(m: MintState, slot: number, windowSlots: number): WindowStats {
  const from = slot - windowSlots;
  let buyVol = 0;
  let sellVol = 0;
  let trades = 0;
  const buyers = new Set<string>();
  for (const t of m.ticks) {
    if (t.slot < from) continue;
    trades += 1;
    if (t.isBuy) {
      buyVol += t.sol;
      if (t.user) buyers.add(t.user);
    } else {
      sellVol += t.sol;
    }
  }
  let oldPrice = 0;
  for (const p of m.prices) {
    if (p.slot <= from) oldPrice = p.price;
    else break;
  }
  if (oldPrice <= 0 && m.prices.length > 0) oldPrice = m.prices[0].price;
  const momentum = oldPrice > 0 && m.price > 0 ? m.price / oldPrice - 1 : 0;
  const volumeSol = buyVol + sellVol;
  return {
    momentum,
    buyShare: volumeSol > 0 ? buyVol / volumeSol : 0,
    buyers: buyers.size,
    volumeSol,
    trades,
  };
}

/** Entry score; higher is bought first when slots are scarce. 0 = no entry. */
export function entryScore(m: MintState, slot: number): number {
  if (m.complete || m.price <= 0) return 0;
  if (m.reserveSol < CFG.minReserveSol || m.reserveSol > CFG.maxReserveSol) return 0;
  if (m.trades < CFG.minTrades) return 0;
  if (m.createdSlot !== null && slot - m.createdSlot > CFG.maxAgeSlots) return 0;
  if (slot - m.lastTradeSlot > 25) return 0; // must still be trading now
  if (m.firstPrice > 0 && m.price / m.firstPrice > CFG.maxMultiple) return 0;
  const w = windowStats(m, slot, CFG.windowSlots);
  if (w.momentum < CFG.minMomentum || w.momentum > CFG.maxMomentum) return 0;
  if (w.buyShare < CFG.minBuyShare) return 0;
  if (w.buyers < CFG.minBuyers) return 0;
  if (w.volumeSol < 1.2) return 0;
  // Prefer strong flow and momentum, mildly prefer deeper reserves.
  return w.momentum * 2 + (w.buyShare - 0.5) + Math.min(w.buyers, 40) / 100 + Math.min(m.reserveSol, 30) / 200;
}

/**
 * Looser second tier, used only at a small stake when the distinct-mint
 * pace falls behind what a 6-hour window needs for the 20-coin guardrail.
 * Still requires real reserve, active trading, rising price and buy flow.
 */
export function fillerScore(m: MintState, slot: number): number {
  if (m.complete || m.price <= 0) return 0;
  if (m.reserveSol < 5 || m.reserveSol > CFG.maxReserveSol) return 0;
  if (m.trades < 25) return 0;
  if (m.createdSlot !== null && slot - m.createdSlot > CFG.maxAgeSlots) return 0;
  if (slot - m.lastTradeSlot > 25) return 0;
  if (m.firstPrice > 0 && m.price / m.firstPrice > CFG.maxMultiple) return 0;
  const w = windowStats(m, slot, CFG.windowSlots);
  if (w.momentum < 0.05 || w.momentum > CFG.maxMomentum) return 0;
  if (w.buyShare < 0.6 || w.buyers < 8 || w.volumeSol < 0.8) return 0;
  return w.momentum + (w.buyShare - 0.5) + Math.min(w.buyers, 30) / 100;
}

/** Distinct mints the bot wants to have traded by `elapsedSlots` in. */
export function paceTarget(elapsedSlots: number): number {
  if (elapsedSlots < 6000) return 0; // let strict entries lead early
  return Math.min(26, Math.floor(elapsedSlots / 2200));
}

export type ExitReason = 'take-profit' | 'stop-loss' | 'trailing' | 'time' | 'stale' | 'complete' | null;

export function exitReason(
  pos: { entrySlot: number; peakPrice: number },
  m: MintState,
  slot: number,
  ret: number,
): ExitReason {
  if (m.complete) return 'complete';
  if (ret >= CFG.takeProfit) return 'take-profit';
  if (ret <= CFG.stopLoss) return 'stop-loss';
  if (pos.peakPrice > 0 && m.price > 0) {
    const peakRet = ret; // peak tracking is price-based below
    void peakRet;
    const dropFromPeak = 1 - m.price / pos.peakPrice;
    // Arm the trail only once the peak itself was well in profit: the peak
    // price is compared with the price implied by break-even via ret.
    const peakGross = (1 + ret) / (1 - Math.min(dropFromPeak, 0.99)) - 1;
    if (peakGross >= CFG.trailArm && dropFromPeak >= CFG.trailDrop) return 'trailing';
  }
  if (slot - pos.entrySlot >= CFG.maxHoldSlots) return 'time';
  if (slot - m.lastTradeSlot >= CFG.staleSlots && slot - pos.entrySlot >= CFG.staleSlots) return 'stale';
  return null;
}

export class TidyBot {
  private hello: Hello | null = null;
  private mints = new Map<string, MintState>();
  private positions = new Map<string, PositionState>();
  private pending = new Map<string, Order>();
  private traded = new Set<string>();
  private cash = 0n;
  private nextId = 1;
  private peakEquitySol = 0;
  private startSlot: number | null = null;

  onHello(hello: Hello): void {
    this.hello = hello;
    this.cash = BigInt(hello.capital.lamports);
    this.peakEquitySol = Number(this.cash) / 1e9;
  }

  private txFee(): bigint {
    if (!this.hello) return 105_000n;
    return BigInt(this.hello.fees.base_fee_lamports) + BigInt(this.hello.fees.priority_fee_lamports);
  }

  private mintState(mint: string, slot: number): MintState {
    let m = this.mints.get(mint);
    if (!m) {
      m = {
        mint,
        createdSlot: null,
        firstPrice: 0,
        price: 0,
        reserveSol: 0,
        trades: 0,
        lastTradeSlot: slot,
        complete: false,
        ticks: [],
        prices: [],
      };
      this.mints.set(mint, m);
    }
    return m;
  }

  private applyReserves(m: MintState, slot: number, vq: string, vt: string, rq: string): void {
    const price = priceOf(vq, vt);
    if (price > 0) {
      if (m.firstPrice <= 0) m.firstPrice = price;
      m.price = price;
      const last = m.prices[m.prices.length - 1];
      if (!last || last.slot !== slot) m.prices.push({ slot, price });
      else last.price = price;
      // Keep a little over one window of history.
      const cutoff = slot - CFG.windowSlots - 60;
      while (m.prices.length > 2 && m.prices[0].slot < cutoff) m.prices.shift();
    }
    m.reserveSol = Number(BigInt(rq)) / 1e9;
  }

  onBatch(batch: Batch): Order[] {
    if (!this.hello) return [];
    const slot = batch.slot;
    if (this.startSlot === null) this.startSlot = slot;

    // Fills first: clear pending, open/close position bookkeeping.
    for (const f of batch.fills) {
      const was = this.pending.get(f.client_id);
      this.pending.delete(f.client_id);
      if (f.status !== 'filled') {
        const pos = this.positions.get(f.mint);
        if (pos && was?.side === 'sell') pos.sellPending = false;
        continue;
      }
      if (f.side === 'buy') {
        const m = this.mints.get(f.mint);
        this.positions.set(f.mint, {
          mint: f.mint,
          entrySlot: f.slot,
          entryPrice: m?.price ?? 0,
          peakPrice: m?.price ?? 0,
          tokens: BigInt(f.token_amount),
          cost: BigInt(f.quote_lamports),
          sellPending: false,
        });
      } else {
        this.positions.delete(f.mint);
      }
    }

    // Account is authoritative for cash and holdings.
    this.cash = BigInt(batch.account.cash_lamports);
    const held = new Set<string>();
    for (const p of batch.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens <= 0n) continue;
      held.add(p.mint);
      const pos = this.positions.get(p.mint);
      if (pos) {
        pos.tokens = tokens;
        pos.cost = BigInt(p.cost_lamports);
      } else {
        const m = this.mints.get(p.mint);
        this.positions.set(p.mint, {
          mint: p.mint,
          entrySlot: slot,
          entryPrice: m?.price ?? 0,
          peakPrice: m?.price ?? 0,
          tokens,
          cost: BigInt(p.cost_lamports),
          sellPending: false,
        });
      }
    }
    for (const mint of [...this.positions.keys()]) {
      if (!held.has(mint) && ![...this.pending.values()].some((o) => o.side === 'buy' && o.mint === mint)) {
        this.positions.delete(mint);
      }
    }

    // Marks refresh reserves for held / pending mints.
    for (const mark of batch.marks) {
      const m = this.mintState(mark.mint, mark.slot);
      this.applyReserves(m, mark.slot, mark.virtual_quote_reserves, mark.virtual_token_reserves, mark.real_quote_reserves);
    }

    // Events in chain order.
    for (const e of batch.events) {
      const m = this.mintState(e.mint, e.slot);
      if (e.event === 'CreateEvent') {
        m.createdSlot = e.slot;
        m.lastTradeSlot = e.slot;
        if (e.virtual_quote_reserves && e.virtual_token_reserves) {
          this.applyReserves(m, e.slot, e.virtual_quote_reserves, e.virtual_token_reserves, '0');
        }
      } else if (e.event === 'TradeEvent') {
        m.trades += 1;
        m.lastTradeSlot = e.slot;
        const sol = Number(BigInt(e.quote_amount ?? e.sol_amount ?? '0')) / 1e9;
        m.ticks.push({ slot: e.slot, isBuy: !!e.is_buy, sol, user: e.user ?? '' });
        const cutoff = e.slot - CFG.windowSlots - 60;
        while (m.ticks.length > 0 && m.ticks[0].slot < cutoff) m.ticks.shift();
        if (m.ticks.length > 600) m.ticks.splice(0, m.ticks.length - 600);
        if (e.virtual_quote_reserves && e.virtual_token_reserves && e.real_quote_reserves) {
          this.applyReserves(m, e.slot, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
        }
      } else {
        m.complete = true;
      }
    }

    const orders: Order[] = [];
    const maxOrders = this.hello.caps.max_orders_per_batch;
    const tx = this.txFee();

    // Exits before entries, so a freed slot can be reused next batch.
    for (const pos of [...this.positions.values()].sort((a, b) => (a.mint < b.mint ? -1 : 1))) {
      if (orders.length >= maxOrders) break;
      if (pos.sellPending || pos.tokens <= 0n) continue;
      if ([...this.pending.values()].some((o) => o.mint === pos.mint)) continue;
      const m = this.mints.get(pos.mint);
      if (!m || m.price <= 0) continue;
      if (m.price > pos.peakPrice) pos.peakPrice = m.price;
      const ret = grossReturn(pos.tokens, pos.cost, m.price);
      const reason = exitReason(pos, m, slot, ret);
      if (!reason) continue;
      const order: Order = {
        side: 'sell',
        client_id: `s${this.nextId++}`,
        mint: pos.mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: CFG.sellSlippageBps,
      };
      orders.push(order);
      this.pending.set(order.client_id, order);
      pos.sellPending = true;
    }

    // Equity / drawdown brake: shrink stakes after a slide, stop after a
    // deep one. Exposure is tiny next to capital, so this is a backstop.
    let equitySol = Number(this.cash) / 1e9;
    for (const pos of this.positions.values()) {
      const m = this.mints.get(pos.mint);
      if (m && m.price > 0) equitySol += (Number(pos.tokens) * m.price) / 1e9;
    }
    if (equitySol > this.peakEquitySol) this.peakEquitySol = equitySol;
    const drawdown = this.peakEquitySol > 0 ? 1 - equitySol / this.peakEquitySol : 0;
    if (drawdown > 0.18) return orders;
    const stakeScale = drawdown > 0.08 ? 0.5 : 1;

    // Entries.
    const committed = new Set<string>(this.positions.keys());
    for (const o of this.pending.values()) if (o.side === 'buy') committed.add(o.mint);
    let slotsFree = this.hello.caps.max_open_positions - committed.size;
    let freeCash = this.cash;
    for (const o of this.pending.values()) {
      freeCash -= tx;
      if (o.side === 'buy') freeCash -= BigInt(o.quote_lamports);
    }

    const elapsed = this.startSlot === null ? 0 : slot - this.startSlot;
    const behindPace = this.traded.size < paceTarget(elapsed);
    const candidates: Array<{ m: MintState; score: number; filler: boolean }> = [];
    for (const m of this.mints.values()) {
      if (this.traded.has(m.mint) || committed.has(m.mint)) continue;
      const score = entryScore(m, slot);
      if (score > 0) {
        candidates.push({ m, score, filler: false });
      } else if (behindPace) {
        const f = fillerScore(m, slot);
        if (f > 0) candidates.push({ m, score: f - 10, filler: true }); // strict first
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.m.mint < b.m.mint ? -1 : 1));

    for (const { m, score, filler } of candidates) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      if (filler && this.traded.size >= paceTarget(elapsed)) continue;
      const capLamports = BigInt(Math.floor(m.reserveSol * 1e9)) *
        BigInt(this.hello.caps.max_order_bps_of_real_reserve) / 10_000n;
      const base = filler ? CFG.fillerStakeSol : CFG.stakeSol * (0.8 + Math.min(score, 1.2) * 0.35);
      const wanted = BigInt(Math.floor(base * stakeScale * 1e9));
      const amount = wanted < capLamports ? wanted : capLamports;
      if (amount < 20_000_000n) continue; // keep round trips well over 0.01 SOL
      if (freeCash < amount + tx) continue;
      const order: Order = {
        side: 'buy',
        client_id: `b${this.nextId++}`,
        mint: m.mint,
        quote_lamports: amount.toString(),
        max_slippage_bps: CFG.buySlippageBps,
      };
      orders.push(order);
      this.pending.set(order.client_id, order);
      this.traded.add(m.mint);
      freeCash -= amount + tx;
      slotsFree -= 1;
    }

    // Prune dead mints occasionally to bound memory on long windows.
    if (batch.seq % 2000 === 1999) {
      for (const [mint, m] of this.mints) {
        if (!this.positions.has(mint) && slot - m.lastTradeSlot > 4000) this.mints.delete(mint);
      }
    }
    return orders;
  }
}
