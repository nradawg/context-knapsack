/**
 * The search.
 *
 * Two things here are not the textbook version, and both are deliberate.
 *
 * 1. Greedy by value density runs twice, once from empty and once seeded with
 *    the single most valuable snippet that fits, and the better run wins.
 *    Without the second run the result can be arbitrarily far from optimal.
 *
 * 2. The lazy evaluation is keyed on `gain / costFloor`, not on the density
 *    last computed. Marginal cost falls as the pack fills, so a remembered
 *    density is not an upper bound on a future one, and the usual lazy
 *    shortcut walks past the snippet that just became the best buy.
 */

import { PackState } from './cost.js';
import {
  buildUniverse,
  internalDisagreement,
  validateBudget,
  type CostModel,
  type Item,
  type PackOptions,
  type Snippet,
  type Universe,
} from './model.js';

export type DropReason = 'exceeds-budget-alone' | 'no-marginal-value' | 'exceeds-remaining-budget' | 'not-selected';

export interface DroppedSnippet {
  readonly id: string;
  readonly reason: DropReason;
  /** What it would have cost on top of the returned pack, not what it costs alone. */
  readonly marginalTokens: number;
  /** What it would have added to coverage on top of the returned pack. */
  readonly marginalValue: number;
}

export interface GuardReport {
  /** Coverage of the plain greedy run, which starts from an empty pack. */
  readonly greedyValue: number;
  /** Coverage of the seeded run, or null when it was not worth running. */
  readonly seededValue: number | null;
  readonly bestSingletonId: string | null;
  readonly bestSingletonValue: number;
  /** True when the seeded run beat plain greedy and was returned instead. */
  readonly fired: boolean;
}

export interface PackStats {
  readonly rounds: number;
  /** Snippets examined across all rounds of the returned run. */
  readonly evaluations: number;
  /** Candidates times rounds. The ceiling laziness works against. */
  readonly exhaustiveEvaluations: number;
}

export interface PackResult {
  readonly snippets: readonly Snippet[];
  readonly ids: readonly string[];
  readonly tokens: number;
  readonly budget: number;
  readonly value: number;
  readonly covered: readonly string[];
  readonly missed: readonly string[];
  readonly dropped: readonly DroppedSnippet[];
  readonly strategy: 'greedy' | 'seeded' | 'empty';
  readonly guard: GuardReport;
  readonly stats: PackStats;
}

export interface Measurement {
  readonly tokens: number;
  readonly value: number;
  readonly covered: readonly string[];
}

interface Candidate {
  readonly index: number;
  readonly gain: number;
  readonly cost: number;
}

interface Run {
  readonly state: PackState;
  readonly rounds: number;
  readonly evaluations: number;
  readonly candidates: number;
}

/**
 * Compare two densities without dividing. Cross multiplication is exact for the
 * integer costs this module uses, so two mathematically equal densities compare
 * equal. That is what lets the lazy path and the exhaustive path resolve ties
 * the same way instead of drifting apart by a rounding bit.
 */
function compareRatio(gainA: number, costA: number, gainB: number, costB: number): number {
  if (costA === 0 && costB === 0) return gainA === gainB ? 0 : gainA > gainB ? 1 : -1;
  if (costA === 0) return gainA > 0 ? 1 : -1;
  if (costB === 0) return gainB > 0 ? -1 : 1;
  const left = gainA * costB;
  const right = gainB * costA;
  return left === right ? 0 : left > right ? 1 : -1;
}

/**
 * A total order over candidates: density, then retrieval score, then id. Ids
 * are unique, so this never reports a tie, which is what makes the chosen set a
 * function of the input rather than of the order candidates were visited in.
 */
function compareCandidates(universe: Universe, a: Candidate, b: Candidate): number {
  const byRatio = compareRatio(a.gain, a.cost, b.gain, b.cost);
  if (byRatio !== 0) return byRatio;
  const itemA = universe.items[a.index]!;
  const itemB = universe.items[b.index]!;
  if (itemA.score !== itemB.score) return itemA.score > itemB.score ? 1 : -1;
  return itemA.snippet.id < itemB.snippet.id ? 1 : -1;
}

/** Binary heap over item indexes, ordered by the lazy bound. */
class BoundHeap {
  private readonly universe: Universe;
  private readonly heap: number[] = [];
  private readonly bound: number[];

  constructor(universe: Universe) {
    this.universe = universe;
    this.bound = new Array<number>(universe.items.length).fill(0);
  }

  get size(): number {
    return this.heap.length;
  }

  boundOf(index: number): number {
    return this.bound[index]!;
  }

  push(index: number, gainBound: number): void {
    this.bound[index] = gainBound;
    this.heap.push(index);
    let child = this.heap.length - 1;
    while (child > 0) {
      const parent = (child - 1) >> 1;
      if (!this.before(this.heap[child]!, this.heap[parent]!)) break;
      this.swap(child, parent);
      child = parent;
    }
  }

  peek(): number | undefined {
    return this.heap[0];
  }

  pop(): number | undefined {
    const top = this.heap[0];
    if (top === undefined) return undefined;
    const last = this.heap.pop()!;
    if (this.heap.length === 0) return top;
    this.heap[0] = last;
    let parent = 0;
    for (;;) {
      const left = parent * 2 + 1;
      let best = parent;
      if (left < this.heap.length && this.before(this.heap[left]!, this.heap[best]!)) best = left;
      if (left + 1 < this.heap.length && this.before(this.heap[left + 1]!, this.heap[best]!)) best = left + 1;
      if (best === parent) return top;
      this.swap(parent, best);
      parent = best;
    }
  }

  private swap(a: number, b: number): void {
    const tmp = this.heap[a]!;
    this.heap[a] = this.heap[b]!;
    this.heap[b] = tmp;
  }

  private before(a: number, b: number): boolean {
    const itemA = this.universe.items[a]!;
    const itemB = this.universe.items[b]!;
    const byRatio = compareRatio(this.bound[a]!, itemA.costFloor, this.bound[b]!, itemB.costFloor);
    if (byRatio !== 0) return byRatio > 0;
    if (itemA.score !== itemB.score) return itemA.score > itemB.score;
    return itemA.snippet.id < itemB.snippet.id;
  }
}

function seedState(universe: Universe, seed: readonly number[]): PackState {
  const state = new PackState(universe);
  for (const index of seed) state.add(universe.items[index]!);
  return state;
}

/**
 * Greedy with lazy evaluation.
 *
 * Every lazy submodular search needs one invariant: a remembered key is an
 * upper bound on the current one. Value alone gives that for free, since
 * marginal value only falls. Density does not, because the denominator falls
 * too, and a ratio whose denominator shrinks can grow. The repair is to bound
 * the halves separately. The numerator is bounded by the last gain computed,
 * which really is an upper bound on every later gain. The denominator is
 * bounded by `costFloor`, the least this snippet can cost in any pack at all.
 * The product is a looser bound than a remembered density, so it prunes less,
 * but it is never wrong.
 */
function greedyLazy(universe: Universe, seed: readonly number[]): Run {
  const state = seedState(universe, seed);
  const heap = new BoundHeap(universe);
  let candidates = 0;
  for (const item of universe.items) {
    if (state.has(item.index)) continue;
    // Gain against an empty pack is the largest gain this snippet can ever
    // have, so it is a safe first bound.
    heap.push(item.index, item.soloValue);
    candidates++;
  }

  let rounds = 0;
  let evaluations = 0;
  for (;;) {
    let best: Candidate | null = null;
    // Everything examined this round is held out of the heap until the round
    // ends. Pushing a refreshed entry straight back would let it rise to the
    // top and be examined again forever, because its bound sits above its true
    // density whenever its floor sits below its real marginal cost.
    const examined: Array<{ index: number; gain: number }> = [];

    while (heap.size > 0) {
      const top = heap.peek()!;
      if (best !== null && compareRatio(heap.boundOf(top), universe.items[top]!.costFloor, best.gain, best.cost) < 0) {
        // Every remaining entry has a bound no larger than this one, and a
        // bound is an upper bound on the true density, so none of them can beat
        // what we already hold. Ties are not skipped: a tie on density is
        // settled by score and id, and might go the other way.
        break;
      }
      heap.pop();
      const item = universe.items[top]!;
      evaluations++;
      const gain = state.marginalValue(item);
      // Marginal value never rises again, so a snippet that has run out of
      // anything to contribute is out for good.
      if (gain <= 0) continue;
      const cost = state.marginalCost(item);
      examined.push({ index: top, gain });
      // Dropping this snippet for the rest of the search is sound, but not for
      // the usual reason. Its marginal cost is not fixed, it falls. What is
      // fixed is that cost(pack + this) only ever grows as the pack grows, and
      // that total is what the budget is compared against.
      if (cost > state.remaining) continue;
      const candidate: Candidate = { index: top, gain, cost };
      if (best === null || compareCandidates(universe, candidate, best) > 0) best = candidate;
    }

    for (const entry of examined) {
      if (best !== null && entry.index === best.index) continue;
      heap.push(entry.index, entry.gain);
    }
    if (best === null) break;
    state.add(universe.items[best.index]!);
    rounds++;
  }

  return { state, rounds, evaluations, candidates };
}

/** The same search with every candidate scored every round. Used to audit the lazy one. */
function greedyExhaustive(universe: Universe, seed: readonly number[]): Run {
  const state = seedState(universe, seed);
  const alive = new Set<number>();
  for (const item of universe.items) if (!state.has(item.index)) alive.add(item.index);
  const candidates = alive.size;

  let rounds = 0;
  let evaluations = 0;
  for (;;) {
    let best: Candidate | null = null;
    const exhausted: number[] = [];
    for (const index of alive) {
      const item = universe.items[index]!;
      evaluations++;
      const gain = state.marginalValue(item);
      if (gain <= 0) {
        exhausted.push(index);
        continue;
      }
      const cost = state.marginalCost(item);
      if (cost > state.remaining) continue;
      const candidate: Candidate = { index, gain, cost };
      if (best === null || compareCandidates(universe, candidate, best) > 0) best = candidate;
    }
    for (const index of exhausted) alive.delete(index);
    if (best === null) break;
    alive.delete(best.index);
    state.add(universe.items[best.index]!);
    rounds++;
  }

  return { state, rounds, evaluations, candidates };
}

function idsOf(universe: Universe, indexes: readonly number[]): string[] {
  return indexes.map((index) => universe.items[index]!.snippet.id);
}

function runGreedy(universe: Universe, seed: readonly number[], audit: boolean): Run {
  const lazy = greedyLazy(universe, seed);
  if (!audit) return lazy;
  const lazyIds = idsOf(universe, lazy.state.selected);
  const exactIds = idsOf(universe, greedyExhaustive(universe, seed).state.selected);
  if (lazyIds.length !== exactIds.length || lazyIds.some((id, i) => id !== exactIds[i])) {
    internalDisagreement(lazyIds, exactIds);
  }
  return lazy;
}

/** Coverage is a sum of floats, so equality between two runs needs a tolerance. */
function clearlyGreater(a: number, b: number): boolean {
  return a - b > 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

function pickWinner(universe: Universe, plain: Run, seeded: Run | null): { run: Run; strategy: 'greedy' | 'seeded' } {
  if (seeded === null) return { run: plain, strategy: 'greedy' };
  if (clearlyGreater(seeded.state.coverage, plain.state.coverage)) return { run: seeded, strategy: 'seeded' };
  if (clearlyGreater(plain.state.coverage, seeded.state.coverage)) return { run: plain, strategy: 'greedy' };
  // Equal coverage: prefer the cheaper pack, then settle it on ids, so the
  // answer does not depend on which run happened to be built first.
  if (seeded.state.tokens !== plain.state.tokens) {
    return seeded.state.tokens < plain.state.tokens ? { run: seeded, strategy: 'seeded' } : { run: plain, strategy: 'greedy' };
  }
  const a = idsOf(universe, plain.state.selected).sort().join(' ');
  const b = idsOf(universe, seeded.state.selected).sort().join(' ');
  return b < a ? { run: seeded, strategy: 'seeded' } : { run: plain, strategy: 'greedy' };
}

/**
 * The guard the textbook version leaves out.
 *
 * Density greedy alone has no approximation ratio under a budget. One cheap
 * snippet with a high ratio takes the room a far more valuable one needed, and
 * the gap between what you get and the best answer grows without limit as that
 * valuable snippet grows. Running greedy again from the single most valuable
 * snippet that fits, and keeping whichever run covered more, removes that
 * failure, because the seeded run is never worth less than that snippet alone.
 */
function bestSingleton(universe: Universe): Item | null {
  let best: Item | null = null;
  for (const item of universe.items) {
    if (item.soloCost > universe.budget || item.soloValue <= 0) continue;
    if (best === null || item.soloValue > best.soloValue) {
      best = item;
    } else if (item.soloValue === best.soloValue) {
      if (item.soloCost < best.soloCost) best = item;
      else if (item.soloCost === best.soloCost && item.snippet.id < best.snippet.id) best = item;
    }
  }
  return best;
}

export function pack(snippets: readonly Snippet[], options: PackOptions): PackResult {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('pack requires an options object carrying at least a budget.');
  }
  const budget = validateBudget(options.budget);
  const universe = buildUniverse(snippets, options, budget);
  const audit = options.audit === true;

  const plain = runGreedy(universe, [], audit);
  const singleton = bestSingleton(universe);
  // Re-running from a snippet greedy already opened with would reproduce the
  // same search, so skip it rather than pay for it.
  const seeded = singleton !== null && plain.state.selected[0] !== singleton.index ? runGreedy(universe, [singleton.index], audit) : null;
  const { run, strategy } = pickWinner(universe, plain, seeded);
  const state = run.state;

  const chosen = state.selected.map((index) => universe.items[index]!);
  const ordered = options.order === 'input' ? [...chosen].sort((a, b) => a.index - b.index) : chosen;

  const dropped: DroppedSnippet[] = [];
  for (const item of universe.items) {
    if (state.has(item.index)) continue;
    const marginalValue = state.marginalValue(item);
    const marginalTokens = state.marginalCost(item);
    let reason: DropReason;
    if (item.soloCost > budget) reason = 'exceeds-budget-alone';
    else if (marginalValue <= 0) reason = 'no-marginal-value';
    else if (marginalTokens > state.remaining) reason = 'exceeds-remaining-budget';
    else reason = 'not-selected';
    dropped.push({ id: item.snippet.id, reason, marginalTokens, marginalValue });
  }

  return {
    snippets: ordered.map((item) => item.snippet),
    ids: ordered.map((item) => item.snippet.id),
    tokens: state.tokens,
    budget,
    value: state.coverage,
    covered: state.coveredConcepts(),
    missed: state.missedConcepts(),
    dropped,
    strategy: state.selected.length === 0 ? 'empty' : strategy,
    guard: {
      greedyValue: plain.state.coverage,
      seededValue: seeded === null ? null : seeded.state.coverage,
      bestSingletonId: singleton === null ? null : singleton.snippet.id,
      bestSingletonValue: singleton === null ? 0 : singleton.soloValue,
      fired: strategy === 'seeded',
    },
    stats: { rounds: run.rounds, evaluations: run.evaluations, exhaustiveEvaluations: run.rounds * run.candidates },
  };
}

/**
 * Cost and coverage of an exact set of snippets, under the same model `pack`
 * uses. Useful for checking a hand assembled pack against a budget, and for
 * comparing what `pack` chose against what you already had.
 */
export function measure(snippets: readonly Snippet[], model: CostModel = {}): Measurement {
  const universe = buildUniverse(snippets, model, Number.POSITIVE_INFINITY);
  const state = new PackState(universe);
  for (const item of universe.items) state.add(item);
  return { tokens: state.tokens, value: state.coverage, covered: state.coveredConcepts() };
}
