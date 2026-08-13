/**
 * Input types, validation, and the interned universe the packer works on.
 *
 * Everything the search needs about a snippet is resolved once, here: concept
 * ids, shared region ids, document membership, and the two derived numbers the
 * search leans on, `soloCost` and `costFloor`. Deriving them inside the
 * selection loop instead is where a stale or inconsistent value would hide.
 */

export type ErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_BUDGET'
  | 'INVALID_OPTION'
  | 'DUPLICATE_SNIPPET_ID'
  | 'INVALID_TOKEN_COUNT'
  | 'INVALID_SCORE'
  | 'MISSING_CONCEPTS'
  | 'DUPLICATE_CONCEPT'
  | 'UNKNOWN_CONCEPT'
  | 'INVALID_CONCEPT_WEIGHT'
  | 'DUPLICATE_SHARED_REGION'
  | 'SHARED_REGION_CONFLICT'
  | 'SHARED_REGION_OVERFLOW'
  | 'MISSING_DOC_ID'
  | 'INTERNAL_DISAGREEMENT';

export class KnapsackError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'KnapsackError';
    this.code = code;
  }
}

/** A run of text that appears verbatim inside more than one snippet. */
export interface SharedRegion {
  readonly id: string;
  readonly tokens: number;
}

export interface Snippet {
  readonly id: string;
  /** Token count of the snippet body on its own, from your tokenizer. */
  readonly tokens: number;
  /** What this snippet tells you. Coverage is scored over these, not over text. */
  readonly concepts: readonly string[];
  /** Which document it came from, if you charge a per document header. */
  readonly docId?: string;
  /** Regions of this body that other snippets also contain. */
  readonly shares?: readonly SharedRegion[];
  /** Retrieval score. Used only to break exact ties in packing order. */
  readonly score?: number;
}

export interface CostModel {
  readonly conceptWeights?: Readonly<Record<string, number>>;
  /** Framing charged once per snippet placed in the pack. */
  readonly perSnippetTokens?: number;
  /** Framing charged once per distinct document represented in the pack. */
  readonly perDocTokens?: number;
  /**
   * What the second and later coverings of a concept are worth, as a fraction
   * of the first. 0 is pure coverage. Must stay below 1, or the value function
   * loses diminishing returns and the packing order stops meaning anything.
   */
  readonly redundancyCredit?: number;
}

export interface PackOptions extends CostModel {
  readonly budget: number;
  /** Order of `snippets` in the result. Selection order by default. */
  readonly order?: 'selection' | 'input';
  /** Run the exhaustive search alongside the lazy one and throw if they disagree. */
  readonly audit?: boolean;
}

export interface Item {
  readonly index: number;
  readonly snippet: Snippet;
  readonly concepts: readonly number[];
  readonly regions: readonly number[];
  readonly docIndex: number;
  /** Body tokens no other snippet can ever pay for. */
  readonly uniqueTokens: number;
  /** Cost of packing this snippet and nothing else. */
  readonly soloCost: number;
  /** Coverage value of this snippet and nothing else. */
  readonly soloValue: number;
  /**
   * The smallest marginal cost this snippet can have over every set it might
   * be added to. This is the denominator of the lazy bound, and the reason
   * that bound stays valid when marginal cost falls.
   */
  readonly costFloor: number;
  readonly score: number;
}

export interface Universe {
  readonly items: readonly Item[];
  readonly conceptNames: readonly string[];
  readonly conceptWeights: readonly number[];
  readonly regionTokens: readonly number[];
  readonly docs: number;
  readonly budget: number;
  readonly perSnippetTokens: number;
  readonly perDocTokens: number;
  readonly redundancyCredit: number;
}

function fail(code: ErrorCode, message: string): never {
  throw new KnapsackError(code, message);
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `an array of length ${value.length}`;
  return `a value of type ${typeof value}`;
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function wholeTokens(value: unknown, code: ErrorCode, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fail(code, `${what} must be a whole number of tokens that is zero or greater, and it was ${describe(value)}. A budget is worth exactly as much as the counts it is compared against, so this module will not round, coerce, or guess one. Count the text with the tokenizer you will send the pack through and pass that number.`);
  }
  return value as number;
}

function nonEmptyString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail('INVALID_INPUT', `${what} must be a non empty string, and it was ${describe(value)}. These identifiers are how snippets, documents, and shared regions are matched against each other, so an empty or missing one would quietly merge things that are not the same. Give it a real id.`);
  }
  return value as string;
}

export function validateBudget(budget: unknown): number {
  if (typeof budget !== 'number' || !Number.isInteger(budget) || budget < 0) {
    fail('INVALID_BUDGET', `The budget option must be a whole number of tokens that is zero or greater, and it was ${describe(budget)}. The budget is the only thing standing between this pack and a request the provider rejects, so there is no default to fall back on. Pass what is left after your instructions, your tool schemas, and the space you reserve for the answer.`);
  }
  return budget as number;
}

function readCostModel(model: CostModel): { perSnippetTokens: number; perDocTokens: number; redundancyCredit: number } {
  const perSnippetTokens = model.perSnippetTokens === undefined ? 0 : wholeTokens(model.perSnippetTokens, 'INVALID_OPTION', 'perSnippetTokens');
  const perDocTokens = model.perDocTokens === undefined ? 0 : wholeTokens(model.perDocTokens, 'INVALID_OPTION', 'perDocTokens');
  const credit = model.redundancyCredit === undefined ? 0 : model.redundancyCredit;
  if (typeof credit !== 'number' || !Number.isFinite(credit) || credit < 0 || credit >= 1) {
    fail('INVALID_OPTION', `redundancyCredit must be a number from 0 up to but not including 1, and it was ${describe(credit)}. At 1 or above the second copy of a fact is worth as much as the first, the value function stops having diminishing returns, and every claim this module makes about its packing order becomes false. Use 0 for pure coverage, or something like 0.2 to give a confirming snippet partial credit.`);
  }
  return { perSnippetTokens, perDocTokens, redundancyCredit: credit };
}

function readWeights(model: CostModel): Map<string, number> | null {
  const raw = model.conceptWeights;
  if (raw === undefined) return null;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    fail('INVALID_OPTION', `conceptWeights must be an object mapping concept names to positive numbers, and it was ${describe(raw)}. Leave it out entirely if every concept should count the same.`);
  }
  const weights = new Map<string, number>();
  for (const [name, weight] of Object.entries(raw)) {
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0) {
      fail('INVALID_CONCEPT_WEIGHT', `conceptWeights[${quote(name)}] is ${describe(weight)}. A concept weight must be a finite number greater than zero, because zero and negative weights break the diminishing returns the packing order relies on and the result would no longer be the set this module claims to compute. Express low importance with a small positive weight instead.`);
    }
    weights.set(name, weight);
  }
  return weights;
}

interface Draft {
  snippet: Snippet;
  concepts: number[];
  regions: number[];
  doc: number;
  uniqueTokens: number;
  soloValue: number;
  score: number;
}

export function buildUniverse(snippets: readonly Snippet[], model: CostModel, budget: number): Universe {
  if (!Array.isArray(snippets)) {
    fail('INVALID_INPUT', `Expected an array of snippets, and received ${describe(snippets)}. There is nothing sensible to pack from anything else, so this call stops here.`);
  }
  const { perSnippetTokens, perDocTokens, redundancyCredit } = readCostModel(model);
  const declaredWeights = readWeights(model);

  const conceptIndex = new Map<string, number>();
  const conceptNames: string[] = [];
  const conceptWeights: number[] = [];
  const regionIndex = new Map<string, number>();
  const regionTokens: number[] = [];
  const regionFirstOwner: string[] = [];
  const regionOwners: number[] = [];
  const docIndex = new Map<string, number>();
  const docMembers: number[] = [];
  const seenIds = new Set<string>();
  const drafts: Draft[] = [];

  for (const snippet of snippets) {
    if (typeof snippet !== 'object' || snippet === null) {
      fail('INVALID_INPUT', `Expected every element of snippets to be an object, and found ${describe(snippet)}. Remove it, or give it the id, tokens, and concepts fields a snippet needs.`);
    }
    const id = nonEmptyString(snippet.id, 'A snippet id');
    if (seenIds.has(id)) {
      fail('DUPLICATE_SNIPPET_ID', `Two snippets share the id ${quote(id)}. The id is how a snippet is named in the result and in the dropped list, so a duplicate would make both unreadable while letting the same text be packed twice against one budget. Give every snippet a distinct id, or deduplicate before calling pack.`);
    }
    seenIds.add(id);
    const tokens = wholeTokens(snippet.tokens, 'INVALID_TOKEN_COUNT', `Snippet ${quote(id)} tokens`);

    if (!Array.isArray(snippet.concepts)) {
      fail('MISSING_CONCEPTS', `Snippet ${quote(id)} has no concepts array. Coverage is the whole point of this module and it cannot be inferred from the text, so a snippet whose concept set is unknown has an unknown value and packing it would be a guess. Pass concepts: [] if it genuinely covers nothing you are tracking.`);
    }
    const concepts: number[] = [];
    const localConcepts = new Set<string>();
    let soloValue = 0;
    for (const raw of snippet.concepts) {
      const name = nonEmptyString(raw, `A concept of snippet ${quote(id)}`);
      if (localConcepts.has(name)) {
        fail('DUPLICATE_CONCEPT', `Snippet ${quote(id)} lists the concept ${quote(name)} twice. Inside one snippet that is ambiguous: it could mean the snippet covers the concept twice, which this model does not represent, or it could be an accident. List each concept once per snippet, and use redundancyCredit if repeated coverage across different snippets should be worth something.`);
      }
      localConcepts.add(name);
      let ci = conceptIndex.get(name);
      if (ci === undefined) {
        let weight = 1;
        if (declaredWeights !== null) {
          const declared = declaredWeights.get(name);
          if (declared === undefined) {
            fail('UNKNOWN_CONCEPT', `Snippet ${quote(id)} covers the concept ${quote(name)}, which is not listed in conceptWeights. Once you supply weights this module will not invent one, because a guessed weight quietly changes what the pack is optimised for. Add ${quote(name)} to conceptWeights, or drop conceptWeights entirely to weight every concept equally.`);
          }
          weight = declared;
        }
        ci = conceptNames.length;
        conceptIndex.set(name, ci);
        conceptNames.push(name);
        conceptWeights.push(weight);
      }
      concepts.push(ci);
      soloValue += conceptWeights[ci]!;
    }

    const shares = snippet.shares ?? [];
    if (!Array.isArray(shares)) {
      fail('INVALID_INPUT', `Snippet ${quote(id)} has a shares field that is ${describe(shares)}. It must be an array of regions, each with an id and a token count. Leave it out if this snippet shares no text with any other.`);
    }
    const regions: number[] = [];
    const localRegions = new Set<string>();
    let sharedTotal = 0;
    for (const share of shares) {
      if (typeof share !== 'object' || share === null) {
        fail('INVALID_INPUT', `Snippet ${quote(id)} has a shared region that is ${describe(share)}. Every entry in shares must be an object with an id and a token count.`);
      }
      const rid = nonEmptyString(share.id, `A shared region id on snippet ${quote(id)}`);
      const rtok = wholeTokens(share.tokens, 'INVALID_TOKEN_COUNT', `Shared region ${quote(rid)} on snippet ${quote(id)} tokens`);
      if (localRegions.has(rid)) {
        fail('DUPLICATE_SHARED_REGION', `Snippet ${quote(id)} declares the shared region ${quote(rid)} twice. A region is charged once per pack, so listing it twice would double count it inside this one snippet while still charging it once across snippets, and those two numbers would never reconcile. List each region id at most once per snippet.`);
      }
      localRegions.add(rid);
      let ri = regionIndex.get(rid);
      if (ri === undefined) {
        ri = regionTokens.length;
        regionIndex.set(rid, ri);
        regionTokens.push(rtok);
        regionFirstOwner.push(id);
        regionOwners.push(0);
      } else if (regionTokens[ri] !== rtok) {
        fail('SHARED_REGION_CONFLICT', `Shared region ${quote(rid)} is declared as ${regionTokens[ri]} tokens by snippet ${quote(regionFirstOwner[ri]!)} and as ${rtok} tokens by snippet ${quote(id)}. A shared region is one piece of text charged once no matter how many snippets contain it, so it cannot have two sizes, and the packed total would be wrong whichever one was believed. Make the counts agree, or split them into two regions with different ids.`);
      }
      regionOwners[ri] = regionOwners[ri]! + 1;
      regions.push(ri);
      sharedTotal += rtok;
    }
    if (sharedTotal > tokens) {
      fail('SHARED_REGION_OVERFLOW', `Snippet ${quote(id)} is ${tokens} tokens but its shared regions total ${sharedTotal} tokens. Shared regions are parts of the body, so they cannot add up to more than the body itself, and the difference would be charged to the budget as a negative cost. Either lower the region counts or correct the snippet's tokens field.`);
    }

    let doc = -1;
    if (snippet.docId !== undefined) {
      const docId = nonEmptyString(snippet.docId, `The docId of snippet ${quote(id)}`);
      const existing = docIndex.get(docId);
      if (existing === undefined) {
        doc = docMembers.length;
        docIndex.set(docId, doc);
        docMembers.push(0);
      } else {
        doc = existing;
      }
      docMembers[doc] = docMembers[doc]! + 1;
    } else if (perDocTokens > 0) {
      fail('MISSING_DOC_ID', `perDocTokens is ${perDocTokens}, but snippet ${quote(id)} has no docId. A per document charge only means something if every snippet says which document it came from, and treating a missing docId as a document of its own would quietly overcharge the budget. Give every snippet a docId, or set perDocTokens to zero.`);
    }

    let score = 0;
    if (snippet.score !== undefined) {
      if (typeof snippet.score !== 'number' || !Number.isFinite(snippet.score)) {
        fail('INVALID_SCORE', `Snippet ${quote(id)} has score ${describe(snippet.score)}. A score must be a finite number because it breaks exact ties in packing order, and a NaN compares false against everything, which would make the order depend on whichever comparison happened to run first. Pass a finite number or leave score out.`);
      }
      score = snippet.score;
    }

    drafts.push({ snippet, concepts, regions, doc, uniqueTokens: tokens - sharedTotal, soloValue, score });
  }

  const items: Item[] = drafts.map((draft, index) => {
    // The floor is what this snippet would still cost if every other candidate
    // were already packed: its own framing, the body tokens nobody else holds,
    // and any region or document header nobody else can pay for. No pack can
    // ever push its marginal cost below this, which is what makes it a safe
    // denominator for a bound that has to outlive changes in cost.
    let costFloor = perSnippetTokens + draft.uniqueTokens;
    let soloCost = perSnippetTokens + draft.uniqueTokens;
    for (const region of draft.regions) {
      soloCost += regionTokens[region]!;
      if (regionOwners[region]! === 1) costFloor += regionTokens[region]!;
    }
    if (draft.doc >= 0) {
      soloCost += perDocTokens;
      if (docMembers[draft.doc]! === 1) costFloor += perDocTokens;
    }
    return {
      index,
      snippet: draft.snippet,
      concepts: draft.concepts,
      regions: draft.regions,
      docIndex: draft.doc,
      uniqueTokens: draft.uniqueTokens,
      soloCost,
      soloValue: draft.soloValue,
      costFloor,
      score: draft.score,
    };
  });

  return { items, conceptNames, conceptWeights, regionTokens, docs: docMembers.length, budget, perSnippetTokens, perDocTokens, redundancyCredit };
}

export function internalDisagreement(lazy: readonly string[], exact: readonly string[]): never {
  fail('INTERNAL_DISAGREEMENT', `Audit mode found that the lazy search and the exhaustive search disagree. The lazy search chose [${lazy.join(', ')}] and the exhaustive search chose [${exact.join(', ')}]. These two paths are required to produce the same set on every input, so this is a bug in context-knapsack and not in your data. Please report it together with the snippets and options that produced it.`);
}
