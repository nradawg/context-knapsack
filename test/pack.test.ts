import { describe, expect, it } from 'vitest';
import { measure, pack, type CostModel, type Snippet } from '../src/index.js';
import {
  bruteForceBest,
  mulberry32,
  naiveCelf,
  naiveDensityGreedy,
  randomInstance,
} from './helpers.js';

/**
 * The fixture that separates a correct lazy search from the usual one.
 *
 * "a" and "y" share a 35 token region. On its own "y" looks like the worst buy
 * in the pool at 0.50 value per token, below "z" at 0.75. The moment "a" is
 * packed, "y" costs 65 instead of 100 and is the best buy at 0.77. A search
 * that remembers densities never looks at it again.
 */
const celfTrap: Snippet[] = [
  { id: 'a', tokens: 40, concepts: ['a'], shares: [{ id: 'r', tokens: 35 }] },
  { id: 'x', tokens: 100, concepts: ['x'] },
  { id: 'y', tokens: 100, concepts: ['y'], shares: [{ id: 'r', tokens: 35 }] },
  { id: 'z', tokens: 40, concepts: ['z'] },
];
const celfModel: CostModel = { conceptWeights: { a: 40, x: 55, y: 50, z: 30 } };
const celfBudget = 120;

describe('the guard that greedy by density needs', () => {
  it('is unbounded bad without it', () => {
    const big = 100_000;
    const snippets: Snippet[] = [
      { id: 'crumb', tokens: 1, concepts: ['crumb'] },
      { id: 'loaf', tokens: big, concepts: ['loaf'] },
    ];
    const model: CostModel = { conceptWeights: { crumb: 2, loaf: big } };
    // Density puts the crumb first at 2.0 against the loaf at 1.0, and the one
    // token it takes is the one token the loaf needed.
    const naive = naiveDensityGreedy(snippets, model, big);
    expect(naive.ids).toEqual(['crumb']);
    expect(naive.value).toBe(2);

    const result = pack(snippets, { ...model, budget: big });
    expect(result.ids).toEqual(['loaf']);
    expect(result.value).toBe(big);
    expect(result.guard.fired).toBe(true);
  });

  it('reports which run won and what the single best snippet was worth', () => {
    const snippets: Snippet[] = [
      { id: 'crumb', tokens: 1, concepts: ['crumb'] },
      { id: 'loaf', tokens: 100, concepts: ['loaf'] },
    ];
    const model: CostModel = { conceptWeights: { crumb: 2, loaf: 100 } };
    const result = pack(snippets, { ...model, budget: 100 });
    expect(result.strategy).toBe('seeded');
    expect(result.guard.greedyValue).toBe(2);
    expect(result.guard.seededValue).toBe(100);
    expect(result.guard.bestSingletonId).toBe('loaf');
    expect(result.guard.bestSingletonValue).toBe(100);
  });

  it('does not run the seeded search when greedy already opens with that snippet', () => {
    const snippets: Snippet[] = [
      { id: 'a', tokens: 10, concepts: ['p', 'q'] },
      { id: 'b', tokens: 40, concepts: ['r'] },
    ];
    const result = pack(snippets, { budget: 100 });
    expect(result.guard.bestSingletonId).toBe('a');
    expect(result.guard.seededValue).toBeNull();
    expect(result.strategy).toBe('greedy');
  });

  it('never returns less than the best single snippet that fits', () => {
    const rng = mulberry32(1234);
    for (let trial = 0; trial < 120; trial++) {
      const { snippets, model, budget } = randomInstance(rng, 8);
      const result = pack(snippets, { ...model, budget });
      expect(result.value).toBeGreaterThanOrEqual(result.guard.bestSingletonValue - 1e-9);
    }
  });

  it('never returns less than plain greedy', () => {
    const rng = mulberry32(99);
    for (let trial = 0; trial < 120; trial++) {
      const { snippets, model, budget } = randomInstance(rng, 8);
      const result = pack(snippets, { ...model, budget });
      expect(result.value).toBeGreaterThanOrEqual(result.guard.greedyValue - 1e-9);
    }
  });
});

describe('costs that change as the pack fills', () => {
  it('picks the snippet whose price dropped', () => {
    const result = pack(celfTrap, { ...celfModel, budget: celfBudget });
    expect(result.ids).toEqual(['a', 'y']);
    expect(result.value).toBe(90);
    expect(result.tokens).toBe(105);
  });

  it('is the optimum for that fixture', () => {
    const best = bruteForceBest(celfTrap, celfModel, celfBudget);
    expect(best.value).toBe(90);
  });

  it('lazy greedy with a cached density returns a strictly worse set', () => {
    const naive = naiveCelf(celfTrap, celfModel, celfBudget);
    expect(naive.ids).toEqual(['a', 'z']);
    expect(naive.value).toBe(70);
    expect(naive.value).toBeLessThan(pack(celfTrap, { ...celfModel, budget: celfBudget }).value);
  });

  it('plain greedy without laziness finds the same set this module does', () => {
    // The bug is in the shortcut, not in greedy. Both correct paths agree.
    const naive = naiveDensityGreedy(celfTrap, celfModel, celfBudget);
    expect(naive.ids).toEqual(['a', 'y']);
  });

  it('audit mode passes on the fixture', () => {
    expect(() => pack(celfTrap, { ...celfModel, budget: celfBudget, audit: true })).not.toThrow();
  });

  it('audit mode passes on random instances with sharing and document headers', () => {
    const rng = mulberry32(20260813);
    for (let trial = 0; trial < 150; trial++) {
      const { snippets, model, budget } = randomInstance(rng, 12);
      expect(() => pack(snippets, { ...model, budget, audit: true })).not.toThrow();
    }
  });

  it('the lazy and exact searches return identical ids on random instances', () => {
    const rng = mulberry32(5150);
    for (let trial = 0; trial < 60; trial++) {
      const { snippets, model, budget } = randomInstance(rng, 14);
      const lazy = pack(snippets, { ...model, budget });
      const audited = pack(snippets, { ...model, budget, audit: true });
      expect(audited.ids).toEqual(lazy.ids);
    }
  });

  it('still skips most of the pool', () => {
    const snippets: Snippet[] = [];
    for (let i = 0; i < 400; i++) {
      snippets.push({ id: `s${i}`, tokens: 20 + (i % 37), concepts: [`c${i % 90}`] });
    }
    const result = pack(snippets, { budget: 4000 });
    expect(result.stats.rounds).toBeGreaterThan(5);
    expect(result.stats.evaluations).toBeLessThan(result.stats.exhaustiveEvaluations);
  });
});

describe('coverage instead of score', () => {
  it('does not fill the budget with five phrasings of one fact', () => {
    const snippets: Snippet[] = [
      { id: 'r1', tokens: 100, concepts: ['refund-window'], score: 0.98 },
      { id: 'r2', tokens: 100, concepts: ['refund-window'], score: 0.97 },
      { id: 'r3', tokens: 100, concepts: ['refund-window'], score: 0.96 },
      { id: 'addr', tokens: 100, concepts: ['return-address'], score: 0.42 },
    ];
    const result = pack(snippets, { budget: 200 });
    expect(result.ids.sort()).toEqual(['addr', 'r1']);
    expect(result.covered).toEqual(['refund-window', 'return-address']);
  });

  it('keeps the highest scoring snippet when several cover the same thing', () => {
    const snippets: Snippet[] = [
      { id: 'low', tokens: 10, concepts: ['fact'], score: 0.1 },
      { id: 'high', tokens: 10, concepts: ['fact'], score: 0.9 },
    ];
    const result = pack(snippets, { budget: 10 });
    expect(result.ids).toEqual(['high']);
  });

  it('breaks a full tie on id so the answer does not move between runs', () => {
    const snippets: Snippet[] = [
      { id: 'bbb', tokens: 10, concepts: ['fact'] },
      { id: 'aaa', tokens: 10, concepts: ['fact'] },
    ];
    expect(pack(snippets, { budget: 10 }).ids).toEqual(['aaa']);
  });

  it('takes a second copy when redundancy is worth paying for', () => {
    const snippets: Snippet[] = [
      { id: 'first', tokens: 10, concepts: ['fact'] },
      { id: 'second', tokens: 10, concepts: ['fact'] },
    ];
    expect(pack(snippets, { budget: 30 }).ids.length).toBe(1);
    expect(pack(snippets, { budget: 30, redundancyCredit: 0.5 }).ids.length).toBe(2);
  });

  it('weights decide which concept is worth the tokens', () => {
    const snippets: Snippet[] = [
      { id: 'cheap', tokens: 50, concepts: ['trivia'] },
      { id: 'dear', tokens: 50, concepts: ['policy'] },
    ];
    const result = pack(snippets, { budget: 50, conceptWeights: { trivia: 1, policy: 9 } });
    expect(result.ids).toEqual(['dear']);
  });

  it('never selects a snippet that covers nothing', () => {
    const snippets: Snippet[] = [
      { id: 'empty', tokens: 1, concepts: [] },
      { id: 'useful', tokens: 10, concepts: ['x'] },
    ];
    const result = pack(snippets, { budget: 1000 });
    expect(result.ids).toEqual(['useful']);
    expect(result.dropped.find((d) => d.id === 'empty')?.reason).toBe('no-marginal-value');
  });

  it('reports what was missed', () => {
    const snippets: Snippet[] = [
      { id: 'a', tokens: 10, concepts: ['covered'] },
      { id: 'b', tokens: 500, concepts: ['missed'] },
    ];
    const result = pack(snippets, { budget: 10 });
    expect(result.covered).toEqual(['covered']);
    expect(result.missed).toEqual(['missed']);
  });
});

describe('budget behaviour', () => {
  it('returns an empty pack for an empty pool', () => {
    const result = pack([], { budget: 1000 });
    expect(result.ids).toEqual([]);
    expect(result.tokens).toBe(0);
    expect(result.strategy).toBe('empty');
    expect(result.guard.bestSingletonId).toBeNull();
  });

  it('returns an empty pack when nothing fits', () => {
    const result = pack([{ id: 'a', tokens: 50, concepts: ['x'] }], { budget: 10 });
    expect(result.ids).toEqual([]);
    expect(result.strategy).toBe('empty');
    expect(result.dropped[0]?.reason).toBe('exceeds-budget-alone');
  });

  it('accepts a zero budget and packs nothing that costs anything', () => {
    const result = pack([{ id: 'a', tokens: 1, concepts: ['x'] }], { budget: 0 });
    expect(result.ids).toEqual([]);
  });

  it('packs a zero token snippet even at a zero budget', () => {
    const result = pack([{ id: 'free', tokens: 0, concepts: ['x'] }], { budget: 0 });
    expect(result.ids).toEqual(['free']);
    expect(result.tokens).toBe(0);
  });

  it('counts the per snippet framing against the budget', () => {
    const snippets: Snippet[] = [
      { id: 'a', tokens: 10, concepts: ['x'] },
      { id: 'b', tokens: 10, concepts: ['y'] },
    ];
    // Each body is 10 tokens, so at 5 tokens of framing the pair costs 30 and
    // at 8 tokens of framing it costs 36.
    expect(pack(snippets, { budget: 30, perSnippetTokens: 5 }).ids.length).toBe(2);
    expect(pack(snippets, { budget: 30, perSnippetTokens: 8 }).ids.length).toBe(1);
  });

  it('never exceeds the budget across random instances', () => {
    const rng = mulberry32(2024);
    for (let trial = 0; trial < 200; trial++) {
      const { snippets, model, budget } = randomInstance(rng, 10);
      const result = pack(snippets, { ...model, budget });
      expect(result.tokens).toBeLessThanOrEqual(budget);
    }
  });

  it('never claims more coverage than the best possible set', () => {
    const rng = mulberry32(4242);
    for (let trial = 0; trial < 25; trial++) {
      const { snippets, model, budget } = randomInstance(rng, 9);
      const result = pack(snippets, { ...model, budget });
      const best = bruteForceBest(snippets, model, budget);
      expect(result.value).toBeLessThanOrEqual(best.value + 1e-9);
    }
  });

  it('reaches at least half the best possible coverage on these instances', () => {
    const rng = mulberry32(777);
    for (let trial = 0; trial < 25; trial++) {
      const { snippets, model, budget } = randomInstance(rng, 9);
      const result = pack(snippets, { ...model, budget });
      const best = bruteForceBest(snippets, model, budget);
      if (best.value === 0) continue;
      expect(result.value).toBeGreaterThan(best.value * 0.5 - 1e-9);
    }
  });
});

describe('result shape', () => {
  it('returns selection order by default', () => {
    const snippets: Snippet[] = [
      { id: 'late', tokens: 100, concepts: ['x'] },
      { id: 'early', tokens: 10, concepts: ['y'] },
    ];
    expect(pack(snippets, { budget: 200 }).ids).toEqual(['early', 'late']);
  });

  it('returns input order on request', () => {
    const snippets: Snippet[] = [
      { id: 'late', tokens: 100, concepts: ['x'] },
      { id: 'early', tokens: 10, concepts: ['y'] },
    ];
    expect(pack(snippets, { budget: 200, order: 'input' }).ids).toEqual(['late', 'early']);
  });

  it('lists every snippet either in the pack or in dropped', () => {
    const rng = mulberry32(8);
    for (let trial = 0; trial < 40; trial++) {
      const { snippets, model, budget } = randomInstance(rng, 11);
      const result = pack(snippets, { ...model, budget });
      expect(result.ids.length + result.dropped.length).toBe(snippets.length);
      const seen = new Set([...result.ids, ...result.dropped.map((d) => d.id)]);
      expect(seen.size).toBe(snippets.length);
    }
  });

  it('echoes the budget it was given', () => {
    expect(pack([], { budget: 4096 }).budget).toBe(4096);
  });

  it('returns the same snippet objects it was given', () => {
    const snippet: Snippet = { id: 'a', tokens: 10, concepts: ['x'] };
    expect(pack([snippet], { budget: 100 }).snippets[0]).toBe(snippet);
  });

  it('is a function of the pool and not of its order', () => {
    const rng = mulberry32(64);
    for (let trial = 0; trial < 40; trial++) {
      const { snippets, model, budget } = randomInstance(rng, 10);
      const shuffled = [...snippets].reverse();
      const a = pack(snippets, { ...model, budget });
      const b = pack(shuffled, { ...model, budget });
      expect([...b.ids].sort()).toEqual([...a.ids].sort());
      expect(b.value).toBeCloseTo(a.value, 9);
    }
  });

  it('is stable across repeated calls', () => {
    const first = pack(celfTrap, { ...celfModel, budget: celfBudget });
    const second = pack(celfTrap, { ...celfModel, budget: celfBudget });
    expect(second.ids).toEqual(first.ids);
    expect(second.tokens).toBe(first.tokens);
  });

  it('reports value that matches measuring the returned set', () => {
    const rng = mulberry32(55);
    for (let trial = 0; trial < 30; trial++) {
      const { snippets, model, budget } = randomInstance(rng, 10);
      const result = pack(snippets, { ...model, budget });
      expect(measure(result.snippets, model).value).toBeCloseTo(result.value, 9);
    }
  });
});
