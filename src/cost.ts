/**
 * The packed state: what a set of snippets costs, what it covers, and what one
 * more snippet would add to each.
 *
 * Both functions here are set functions rather than sums over items, and that
 * is the whole difficulty of this module. `marginalValue` falls as the pack
 * fills because concepts are already covered. `marginalCost` also falls,
 * because shared regions and document headers already paid for are not paid
 * for again. A search that assumes either one is a constant per snippet will
 * be wrong, and wrong quietly.
 */

import type { Item, Universe } from './model.js';

export class PackState {
  private readonly universe: Universe;
  private readonly picked: boolean[];
  private readonly conceptCount: number[];
  private readonly regionCount: number[];
  private readonly docCount: number[];
  private cost = 0;
  private value = 0;
  private readonly order: number[] = [];

  constructor(universe: Universe) {
    this.universe = universe;
    this.picked = new Array<boolean>(universe.items.length).fill(false);
    this.conceptCount = new Array<number>(universe.conceptNames.length).fill(0);
    this.regionCount = new Array<number>(universe.regionTokens.length).fill(0);
    this.docCount = new Array<number>(universe.docs).fill(0);
  }

  get tokens(): number {
    return this.cost;
  }

  get coverage(): number {
    return this.value;
  }

  get remaining(): number {
    return this.universe.budget - this.cost;
  }

  get selected(): readonly number[] {
    return this.order;
  }

  has(index: number): boolean {
    return this.picked[index] === true;
  }

  timesCovered(concept: number): number {
    return this.conceptCount[concept] ?? 0;
  }

  /**
   * Weight of the concepts this snippet would add. The first covering of a
   * concept is worth its full weight and each later one is worth
   * `redundancyCredit` times the one before, which keeps marginal value non
   * increasing as the pack grows. The lazy bound depends on that being true.
   */
  marginalValue(item: Item): number {
    const { conceptWeights, redundancyCredit } = this.universe;
    let gain = 0;
    for (const concept of item.concepts) {
      const seen = this.conceptCount[concept]!;
      const weight = conceptWeights[concept]!;
      gain += seen === 0 ? weight : weight * redundancyCredit ** seen;
    }
    return gain;
  }

  /**
   * Tokens this snippet would add to the pack, not tokens it contains. A
   * region already in the pack is free, and so is a document header already
   * paid for by a sibling snippet.
   */
  marginalCost(item: Item): number {
    const { perSnippetTokens, perDocTokens, regionTokens } = this.universe;
    let cost = perSnippetTokens + item.uniqueTokens;
    for (const region of item.regions) {
      if (this.regionCount[region]! === 0) cost += regionTokens[region]!;
    }
    if (item.docIndex >= 0 && this.docCount[item.docIndex]! === 0) cost += perDocTokens;
    return cost;
  }

  add(item: Item): void {
    if (this.picked[item.index] === true) return;
    this.cost += this.marginalCost(item);
    this.value += this.marginalValue(item);
    this.picked[item.index] = true;
    this.order.push(item.index);
    for (const concept of item.concepts) this.conceptCount[concept] = this.conceptCount[concept]! + 1;
    for (const region of item.regions) this.regionCount[region] = this.regionCount[region]! + 1;
    if (item.docIndex >= 0) this.docCount[item.docIndex] = this.docCount[item.docIndex]! + 1;
  }

  coveredConcepts(): string[] {
    const names: string[] = [];
    for (let i = 0; i < this.conceptCount.length; i++) {
      if (this.conceptCount[i]! > 0) names.push(this.universe.conceptNames[i]!);
    }
    return names.sort();
  }

  missedConcepts(): string[] {
    const names: string[] = [];
    for (let i = 0; i < this.conceptCount.length; i++) {
      if (this.conceptCount[i]! === 0) names.push(this.universe.conceptNames[i]!);
    }
    return names.sort();
  }
}
