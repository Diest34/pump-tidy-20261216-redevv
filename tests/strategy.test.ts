import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CFG,
  TidyBot,
  entryScore,
  exitReason,
  fillerScore,
  paceTarget,
  grossReturn,
  priceOf,
  windowStats,
  type Batch,
  type ChainEvent,
  type Hello,
} from '../strategy.ts';

const MINT = 'So11111111111111111111111111111111111111112';
const hello: Hello = {
  type: 'hello',
  seed: '42',
  capital: { lamports: '10000000000' },
  caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 },
  latency_slots: 2,
  fees: { base_fee_lamports: '5000', priority_fee_lamports: '100000' },
};

function trade(slot: number, price: number, reserveSol: number, user: string, isBuy = true): ChainEvent {
  // virtual token reserve fixed; virtual quote chosen so price matches.
  const vt = 1_000_000_000_000n;
  const vq = BigInt(Math.round(price * Number(vt)));
  return {
    event: 'TradeEvent',
    mint: MINT,
    slot,
    is_buy: isBuy,
    user,
    quote_amount: '200000000',
    virtual_token_reserves: vt.toString(),
    virtual_quote_reserves: vq.toString(),
    real_token_reserves: '500000000000',
    real_quote_reserves: BigInt(Math.round(reserveSol * 1e9)).toString(),
  };
}

function batch(seq: number, slot: number, events: ChainEvent[], extra: Partial<Batch> = {}): Batch {
  return {
    type: 'batch',
    seq,
    slot,
    events,
    marks: [],
    fills: [],
    account: { cash_lamports: '10000000000', positions: [] },
    ...extra,
  };
}

/** Feed a rising, heavily bought coin; return the bot and its last orders. */
function risingBot() {
  const bot = new TidyBot();
  bot.onHello(hello);
  let orders = bot.onBatch(batch(0, 1000, [{
    event: 'CreateEvent', mint: MINT, slot: 1000,
    virtual_token_reserves: '1000000000000',
    virtual_quote_reserves: '30000000000',
    real_token_reserves: '800000000000',
  }]));
  // 60 trades over 180 slots, price 0.030 -> 0.045 (+50%), reserve 14 SOL.
  for (let i = 0; i < 60; i++) {
    const slot = 1005 + i * 3;
    const price = 0.03 + (0.015 * i) / 59;
    orders = bot.onBatch(batch(i + 1, slot, [trade(slot, price, 14, `buyer${i % 18}`)]));
    if (orders.length > 0) return { bot, orders, slot };
  }
  return { bot, orders, slot: 1122 };
}

test('priceOf divides virtual reserves', () => {
  assert.equal(priceOf('30000000000', '1000000000000'), 0.03);
  assert.equal(priceOf('1', '0'), 0);
});

test('grossReturn measures value over cost', () => {
  assert.ok(Math.abs(grossReturn(1000n, 100n, 0.15) - 0.5) < 1e-9);
  assert.equal(grossReturn(0n, 100n, 0.15), 0);
});

test('a rising, well-bought coin gets exactly one capped buy', () => {
  const { orders } = risingBot();
  assert.equal(orders.length, 1);
  const buy = orders[0];
  assert.equal(buy.side, 'buy');
  if (buy.side === 'buy') {
    const amount = BigInt(buy.quote_lamports);
    assert.ok(amount >= 20_000_000n, 'round trip above the 0.01 SOL guardrail');
    assert.ok(amount <= 140_000_000n, 'inside 1% of the 14 SOL reserve');
  }
});

test('the same mint is never bought twice', () => {
  const { bot, slot } = risingBot();
  const again = bot.onBatch(batch(99, slot + 3, [trade(slot + 3, 0.045, 10, 'buyer1')]));
  assert.equal(again.filter((o) => o.side === 'buy').length, 0);
});

test('a flat coin with thin reserve scores zero', () => {
  const bot = new TidyBot();
  bot.onHello(hello);
  bot.onBatch(batch(0, 1000, [{
    event: 'CreateEvent', mint: MINT, slot: 1000,
    virtual_token_reserves: '1000000000000',
    virtual_quote_reserves: '30000000000',
    real_token_reserves: '800000000000',
  }]));
  let orders: ReturnType<TidyBot['onBatch']> = [];
  for (let i = 0; i < 40; i++) {
    const slot = 1005 + i * 3;
    orders = bot.onBatch(batch(i + 1, slot, [trade(slot, 0.03, 2, `buyer${i % 14}`)]));
  }
  assert.equal(orders.length, 0);
});

test('windowStats reports momentum and buy share', () => {
  const m = {
    mint: MINT, createdSlot: 0, firstPrice: 0.03, price: 0.039, reserveSol: 9,
    trades: 3, lastTradeSlot: 200, complete: false,
    ticks: [
      { slot: 190, isBuy: true, sol: 0.6, user: 'a' },
      { slot: 195, isBuy: true, sol: 0.3, user: 'b' },
      { slot: 198, isBuy: false, sol: 0.1, user: 'c' },
    ],
    prices: [{ slot: 40, price: 0.03 }, { slot: 200, price: 0.039 }],
  };
  const w = windowStats(m, 200, CFG.windowSlots);
  assert.ok(Math.abs(w.momentum - 0.3) < 1e-9);
  assert.ok(Math.abs(w.buyShare - 0.9) < 1e-9);
  assert.equal(w.buyers, 2);
});

test('exitReason fires take-profit, stop-loss, trailing, time and stale', () => {
  const base = {
    mint: MINT, createdSlot: 0, firstPrice: 0.03, price: 0.04, reserveSol: 9,
    trades: 50, lastTradeSlot: 500, complete: false, ticks: [], prices: [],
  };
  const pos = { entrySlot: 400, peakPrice: 0.04 };
  assert.equal(exitReason(pos, base, 500, 0.2), 'take-profit');
  assert.equal(exitReason(pos, base, 500, -0.1), 'stop-loss');
  assert.equal(exitReason({ entrySlot: 400, peakPrice: 0.05 }, { ...base, price: 0.042 }, 500, 0.12), 'trailing');
  assert.equal(exitReason({ entrySlot: 0, peakPrice: 0.04 }, base, CFG.maxHoldSlots, 0.01), 'time');
  assert.equal(exitReason({ entrySlot: 300, peakPrice: 0.04 }, { ...base, lastTradeSlot: 300 }, 500, 0.01), 'stale');
  assert.equal(exitReason(pos, base, 500, 0.05), null);
  assert.equal(exitReason(pos, { ...base, complete: true }, 500, 0.05), 'complete');
});

test('entryScore rejects completed and over-extended coins', () => {
  const m = {
    mint: MINT, createdSlot: 0, firstPrice: 0.03, price: 0.3, reserveSol: 20,
    trades: 80, lastTradeSlot: 200, complete: false, ticks: [], prices: [],
  };
  assert.equal(entryScore(m, 200), 0); // 10x the first price
  assert.equal(entryScore({ ...m, price: 0.04, complete: true }, 200), 0);
});

test('a filled buy that runs is sold for take-profit', () => {
  const { bot, orders, slot } = risingBot();
  const buy = orders[0];
  // Fill arrives two slots later: 0.06 SOL of tokens at ~0.042.
  const tokens = 1_400_000_000n;
  bot.onBatch(batch(50, slot + 2, [], {
    fills: [{
      client_id: buy.client_id, mint: MINT, side: 'buy', status: 'filled',
      slot: slot + 2, quote_lamports: '60000000', token_amount: tokens.toString(),
    }],
    account: {
      cash_lamports: '9940000000',
      positions: [{ mint: MINT, token_amount: tokens.toString(), cost_lamports: '60000000' }],
    },
  }));
  // Price jumps to 0.065: value 0.091 SOL on 0.06 cost, past take-profit.
  const sellOrders = bot.onBatch(batch(51, slot + 5, [trade(slot + 5, 0.065, 12, 'buyer2')], {
    account: {
      cash_lamports: '9940000000',
      positions: [{ mint: MINT, token_amount: tokens.toString(), cost_lamports: '60000000' }],
    },
  }));
  assert.equal(sellOrders.length, 1);
  assert.equal(sellOrders[0].side, 'sell');
});

test('determinism: two bots on the same stream agree', () => {
  const a = risingBot().orders;
  const b = risingBot().orders;
  assert.deepEqual(a, b);
});

test('paceTarget only asks for filler trades after the opening slots', () => {
  assert.equal(paceTarget(0), 0);
  assert.equal(paceTarget(5999), 0);
  assert.equal(paceTarget(22000), 10);
  assert.equal(paceTarget(10_000_000), 26);
});

test('fillerScore accepts a decent coin the strict tier rejects', () => {
  const m = {
    mint: MINT, createdSlot: 0, firstPrice: 0.03, price: 0.034, reserveSol: 7,
    trades: 30, lastTradeSlot: 200, complete: false,
    ticks: Array.from({ length: 12 }, (_, i) => ({ slot: 160 + i * 3, isBuy: i % 5 !== 4, sol: 0.15, user: `u${i}` })),
    prices: [{ slot: 40, price: 0.03 }, { slot: 200, price: 0.034 }],
  };
  assert.equal(entryScore(m, 200), 0); // reserve and momentum below strict bar
  assert.ok(fillerScore(m, 200) > 0);
});
