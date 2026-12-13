/**
 * context-knapsack, filling a token budget with what a question needs rather
 * than with what scored highest.
 *
 * A retriever hands back snippets ranked by similarity. Take them in order
 * until the budget runs out and the top of the list is usually five phrasings
 * of the same fact, because near duplicates score near identically. The pack
 * is full, the model still cannot answer, and nothing in the pipeline reports
 * a problem. What you want is coverage: the set of snippets that between them
 * touch the most of what the question needs, for the tokens available.
 *
 * That is budgeted maximisation of a submodular function, and it has two traps
 * that the obvious implementation walks straight into.
 *
 *   1. Greedy by value density has no approximation ratio under a budget. A
 *      cheap snippet with a high ratio takes the room a far more valuable one
 *      needed, and the gap grows without limit. The repair is to also run
 *      greedy from the single best snippet that fits and keep the better of
 *      the two runs. This module always does both.
 *
 *   2. A snippet's cost is not a property of the snippet. Two chunks from a
 *      sliding window share their overlap, two snippets from one document
 *      share its header, and either way the second one costs less once the
 *      first is packed. Marginal cost falls as the pack fills. Lazy greedy
 *      caches a density and trusts it as an upper bound, which is only sound
 *      when the denominator is fixed. Here the denominator shrinks, the cached
 *      key becomes an underestimate, and the search skips the snippet that
 *      just became the best buy. It returns a worse set than plain greedy and
 *      reports nothing, because every invariant it checks still holds.
 *
 * The fix for the second is to stop caching the ratio and bound its halves
 * separately: the numerator by the last gain computed, which really is an
 * upper bound on every later gain, and the denominator by `costFloor`, the
 * least a snippet can cost in any pack whatsoever. That bound survives cost
 * changes. `audit: true` runs the exhaustive search alongside it and throws if
 * the two ever disagree.
 *
 * Token counts are yours to supply. This module never estimates one, and it
 * refuses input where the arithmetic cannot be trusted: a shared region with
 * two different sizes, regions that add up to more than the snippet holding
 * them, a concept with no weight once weights are given.
 */

export { pack, measure } from './pack.js';
export type {
  DropReason,
  DroppedSnippet,
  GuardReport,
  Measurement,
  PackResult,
  PackStats,
} from './pack.js';

export { KnapsackError } from './model.js';
export type { CostModel, ErrorCode, PackOptions, SharedRegion, Snippet } from './model.js';

export { fromRetrieved, parseJsonl } from './adapt.js';
export type { AdaptOptions, AdaptedSnippet } from './adapt.js';
