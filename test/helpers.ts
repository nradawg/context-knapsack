import type { CostModel, Snippet } from '../src/index.js';

/**
 * An independent reimplementation of the cost and value model, written from the
 * README rather than from src, so the tests are not checking the module against
 * itself.
 */
export function directMeasure(subset: readonly Snippet[], model: CostModel): { tokens: number; value: number } {
  const regions = new Set<string>();
  const docs = new Set<string>();
  const counts = new Map<string, number>();
  let tokens = 0;
  let value = 0;
  for (const snippet of subset) {
    tokens += model.perSnippetTokens ?? 0;
    let shared = 0;
    for (const region of snippet.shares ?? []) {
      shared += region.tokens;
      if (!regions.has(region.id)) {
        regions.add(region.id);
        tokens += region.tokens;
      }
    }
    tokens += snippet.tokens - shared;
    if (snippet.docId !== undefined && !docs.has(snippet.docId)) {
      docs.add(snippet.docId);
      tokens += model.perDocTokens ?? 0;
    }
    for (const concept of snippet.concepts) {
      const seen = counts.get(concept) ?? 0;
      const weight = model.conceptWeights?.[concept] ?? 1;
      value += seen === 0 ? weight : weight * (model.redundancyCredit ?? 0) ** seen;
      counts.set(concept, seen + 1);
    }
  }
  return { tokens, value };
}

/** Best achievable coverage under the budget. Exponential, so keep the pool small. */
export function bruteForceBest(
  snippets: readonly Snippet[],
  model: CostModel,
  budget: number,
): { value: number; ids: string[] } {
  let bestValue = 0;
  let bestIds: string[] = [];
  const total = 1 << snippets.length;
  for (let mask = 0; mask < total; mask++) {
    const subset: Snippet[] = [];
    for (let i = 0; i < snippets.length; i++) {
      if ((mask & (1 << i)) !== 0) subset.push(snippets[i]!);
    }
    const { tokens, value } = directMeasure(subset, model);
    if (tokens > budget) continue;
    if (value > bestValue + 1e-9) {
      bestValue = value;
      bestIds = subset.map((s) => s.id);
    }
  }
  return { value: bestValue, ids: bestIds };
}

/**
 * Greedy by value density with no guard and no laziness. This is the version
 * that is four lines longer than sorting by score and is still unbounded bad.
 */
export function naiveDensityGreedy(
  snippets: readonly Snippet[],
  model: CostModel,
  budget: number,
): { ids: string[]; value: number } {
  const chosen: Snippet[] = [];
  const remaining = new Set(snippets);
  for (;;) {
    let best: { snippet: Snippet; density: number } | null = null;
    const base = directMeasure(chosen, model);
    for (const snippet of remaining) {
      const next = directMeasure([...chosen, snippet], model);
      const gain = next.value - base.value;
      const cost = next.tokens - base.tokens;
      if (gain <= 0) continue;
      if (next.tokens > budget) continue;
      const density = cost === 0 ? Number.POSITIVE_INFINITY : gain / cost;
      if (best === null || density > best.density) best = { snippet, density };
    }
    if (best === null) break;
    remaining.delete(best.snippet);
    chosen.push(best.snippet);
  }
  return { ids: chosen.map((s) => s.id), value: directMeasure(chosen, model).value };
}

/**
 * Lazy greedy in the form everyone writes it: cache the density, trust a fresh
 * key as the winner, and throw away anything that does not fit right now. Every
 * one of those three steps is sound when cost is a constant per item.
 */
export function naiveCelf(
  snippets: readonly Snippet[],
  model: CostModel,
  budget: number,
): { ids: string[]; value: number } {
  interface Entry {
    snippet: Snippet;
    key: number;
    stamp: number;
    dead: boolean;
  }
  const entries: Entry[] = snippets.map((snippet) => {
    const alone = directMeasure([snippet], model);
    return {
      snippet,
      key: alone.tokens === 0 ? Number.POSITIVE_INFINITY : alone.value / alone.tokens,
      stamp: -1,
      dead: false,
    };
  });
  const chosen: Snippet[] = [];
  let round = 0;
  for (;;) {
    let picked: Entry | null = null;
    for (;;) {
      const live = entries.filter((e) => !e.dead);
      if (live.length === 0) break;
      live.sort((a, b) => b.key - a.key);
      const top = live[0]!;
      const base = directMeasure(chosen, model);
      const next = directMeasure([...chosen, top.snippet], model);
      const gain = next.value - base.value;
      const cost = next.tokens - base.tokens;
      if (gain <= 0 || next.tokens > budget) {
        top.dead = true;
        continue;
      }
      if (top.stamp === round) {
        picked = top;
        break;
      }
      top.key = cost === 0 ? Number.POSITIVE_INFINITY : gain / cost;
      top.stamp = round;
    }
    if (picked === null) break;
    picked.dead = true;
    chosen.push(picked.snippet);
    round++;
  }
  return { ids: chosen.map((s) => s.id), value: directMeasure(chosen, model).value };
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Instance {
  snippets: Snippet[];
  model: CostModel;
  budget: number;
}

export function randomInstance(rng: () => number, count: number): Instance {
  const conceptPool = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const regionPool = [
    { id: 'r1', tokens: 5 },
    { id: 'r2', tokens: 11 },
    { id: 'r3', tokens: 23 },
  ];
  const weights: Record<string, number> = {};
  for (const concept of conceptPool) weights[concept] = 1 + Math.floor(rng() * 5);

  const snippets: Snippet[] = [];
  let totalTokens = 0;
  for (let i = 0; i < count; i++) {
    const shares = regionPool.filter(() => rng() < 0.3);
    const sharedTotal = shares.reduce((sum, r) => sum + r.tokens, 0);
    const tokens = sharedTotal + 1 + Math.floor(rng() * 60);
    const concepts = conceptPool.filter(() => rng() < 0.35);
    totalTokens += tokens;
    snippets.push({
      id: `s${i}`,
      tokens,
      concepts,
      shares,
      docId: `d${Math.floor(rng() * 3)}`,
      score: Math.round(rng() * 1000) / 1000,
    });
  }
  return {
    snippets,
    model: {
      conceptWeights: weights,
      perSnippetTokens: Math.floor(rng() * 4),
      perDocTokens: Math.floor(rng() * 12),
      redundancyCredit: rng() < 0.5 ? 0 : 0.25,
    },
    budget: Math.max(1, Math.floor(totalTokens * (0.15 + rng() * 0.5))),
  };
}
