// The browser's trade plans: buy by weight, sell all, rebalance.

import assert from 'node:assert/strict';
import test from 'node:test';
import { planBuy, planRebalance, planSellAll } from '../src/web/app.js';

const M = (mint, weight) => ({ mint, symbol: mint, weight });
const T = (raw, decimals = 6) => ({ raw: BigInt(raw), decimals, ui: raw / 10 ** decimals });

test('buy: SOL split by weight, legs under 0.001 SOL dropped', () => {
  const legs = planBuy([M('A', 0.5), M('B', 0.3), M('C', 0.2)], 1_000_000_000n);
  assert.deepEqual(legs.map((l) => [l.mint, l.amount]), [['A', 500_000_000n], ['B', 300_000_000n], ['C', 200_000_000n]]);
  assert.equal(planBuy([M('A', 0.999), M('B', 0.001)], 100_000_000n).length, 1);
});

test('sell all: every held mint once', () => {
  const tokens = new Map([['A', T(5)], ['B', T(7)]]);
  assert.deepEqual(planSellAll(tokens, ['A', 'B', 'C', 'A']).map((l) => [l.mint, l.amount]), [['A', 5n], ['B', 7n]]);
});

test('rebalance: a coin that left is sold in full; an overweight is trimmed to target; the under ones get the SOL', () => {
  const members = [M('A', 0.5), M('B', 0.5)];
  const tokens = new Map([['A', T(800_000)], ['B', T(100_000)], ['OLD', T(100_000)]]);
  const values = new Map([['A', 80], ['B', 10], ['OLD', 10]]);
  const plan = planRebalance(members, tokens, values, ['OLD']);
  const old = plan.sells.find((s) => s.mint === 'OLD');
  assert.equal(old.amount, 100_000n);
  const a = plan.sells.find((s) => s.mint === 'A');
  assert.equal(a.amount, 300_000n, 'A: $80 of $100 -> $50, sell 3/8');
  assert.deepEqual(plan.buyWeights.map((b) => [b.mint, b.weight]), [['B', 1]]);
  assert.equal(plan.total, 100);
});

test('rebalance: within 5 points sells nothing', () => {
  const plan = planRebalance([M('A', 0.5), M('B', 0.5)], new Map([['A', T(1)], ['B', T(1)]]), new Map([['A', 52], ['B', 48]]));
  assert.equal(plan.sells.length, 0);
});
