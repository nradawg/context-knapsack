# context-knapsack

Fill a token budget with what the question needs, not with what scored highest.

```ts
import { pack } from 'context-knapsack';

const result = pack(snippets, {
  budget: 4_000,
  perSnippetTokens: 8,                                  // your framing per snippet
  perDocTokens: 40,                                     // charged once per document
  conceptWeights: { 'refund-window': 3, 'return-address': 1 },
});

result.ids;      // ['doc7#2', 'doc3#0', 'doc7#3']
result.tokens;   // 3_912
result.covered;  // ['refund-window', 'return-address']
result.missed;   // ['restocking-fee']
result.dropped;  // why every other snippet is not in there
```

A snippet declares what it costs and what it covers:

```ts
const snippets = [
  {
    id: 'doc7#2',
    tokens: 512,                                        // counted with your tokenizer
    concepts: ['refund-window', 'restocking-fee'],
    docId: 'doc7',
    shares: [{ id: 'doc7:overlap-2-3', tokens: 96 }],   // also inside doc7#3
    score: 0.91,                                        // tie breaks only
  },
];
```

There is no tokenizer in here and no default for `budget`. Both are yours.

## Feeding it what your retriever returns

`fromRetrieved` maps common retrieval shapes to snippets, so you do not have to
write that mapping by hand:

```ts
import { fromRetrieved, pack, parseJsonl } from 'context-knapsack';

const snippets = fromRetrieved(results, {
  countTokens: (text) => myTokenizer.encode(text).length,   // required
  concepts: 'tags',                 // a metadata field, or (text, metadata, source) => string[]
});

const result = pack(snippets, { budget: 4_000 });
const context = result.ids.map((id) => snippets.find((s) => s.id === id)!.text);
```

It accepts, mixed freely in one array:

- plain objects with `text`, `content`, `pageContent`, or `page_content`, and
  optional `id`, `score`, `docId`, `metadata`
- LangChain documents, and `[document, score]` pairs
- LlamaIndex `NodeWithScore` (`{ node: { id_, text, metadata }, score }`)
- OpenAI file search results (`{ file_id, filename, score, text }`, or with a
  `content` array of text parts)
- Anthropic `search_result` and `document` content blocks
- Anthropic `tool_result` blocks, which are opened up: each nested search
  result becomes a snippet, and a plain text result becomes one snippet

`docId` comes from `docId`, `ref_doc_id`, `file_id`, a search result's `source`,
or `metadata.source` / `metadata.file_name`. A missing id is generated as
`<docId>#<n>` from the position in the input. Each returned snippet keeps its
`text`. `parseJsonl` reads a JSONL export into an array you can pass straight in.

It does not guess. `countTokens` and `concepts` are required, a shape with no
text it can find is an `INVALID_INPUT` error, and it never declares `shares`:
overlap between chunks is still yours to declare.

## Taking the top k packs the same fact five times

Retrieval ranks by similarity, and near duplicates score near identically. Take
snippets in rank order until the budget runs out and the top of the list is
often five phrasings of one sentence. The pack is full, the model still cannot
answer the second half of the question, and nothing reports a problem.

What you want is the set that between them touches the most of what the question
needs, for the tokens available. That is budgeted maximisation of a submodular
function, and it has two traps.

## Trap one: greedy by density has no worst case bound

The standard move is to sort by value per token and take until full. Two
snippets, budget 100000:

| snippet | tokens | value | value per token |
| ------- | ------ | ----- | --------------- |
| crumb   | 1      | 2     | 2.00            |
| loaf    | 100000 | 100000| 1.00            |

Greedy takes the crumb, because 2.00 beats 1.00. The one token it spent is the
one token the loaf needed. Greedy returns 2 where 100000 was available, and the
gap is not bounded by anything: grow the loaf and the gap grows with it.

The repair is one extra run. Greedy again, seeded with the single most valuable
snippet that fits on its own, and return whichever run covered more. The seeded
run is never worth less than that snippet alone, so the failure above cannot
happen. `pack` always does both and tells you which won:

```ts
result.strategy;                 // 'seeded'
result.guard.greedyValue;        // 2
result.guard.seededValue;        // 100000
result.guard.bestSingletonId;    // 'loaf'
```

This is the part most implementations omit. It costs one more pass and it is the
difference between an approximation and a number with no relationship to the
answer.

## Trap two: what a snippet costs depends on what is already packed

Two chunks from a sliding window share their overlap. Two snippets from one
document share its header. Either way, the second one costs less once the first
is in. Marginal cost is a function of the pack, not a field on the snippet:

```
cost(S) = perSnippetTokens * |S|
        + perDocTokens * (distinct documents in S)
        + unique body tokens of each snippet in S
        + tokens of each distinct shared region in S
```

That model is declarative. You say which regions are shared and how large they
are, and this module charges each one once. It never diffs your text.

## Where the two traps meet, and why lazy greedy is wrong here

Lazy greedy (CELF) is the standard way to make greedy fast. Cache each
snippet's value per token in a heap. Each round, pop the top, recompute it, and
if it is still on top, take it without touching anything else. The argument is
that a cached key is an upper bound on the current key, so anything below the
winner cannot have risen above it.

That argument is about the numerator. Marginal value falls as concepts get
covered, so a cached gain really is an upper bound on a later gain. The
denominator is assumed constant, and here it is not. It falls too. A ratio whose
denominator shrinks can grow, so a cached density is not an upper bound on a
later density, and the pruning step walks past a snippet that has since become
the best buy in the pool.

Four snippets, budget 120, where `a` and `y` share a 35 token region:

| snippet | tokens | value | value per token, alone |
| ------- | ------ | ----- | ---------------------- |
| a       | 40     | 40    | 1.00                   |
| z       | 40     | 30    | 0.75                   |
| x       | 100    | 55    | 0.55                   |
| y       | 100    | 50    | 0.50                   |

Round one takes `a`, which is right under any policy. Round two is where it
splits. Once `a` is packed, `y` costs 65 rather than 100, so it is worth 0.77
per token and is the best remaining buy. Lazy greedy never looks at it. It pops
`z`, sees the cached 0.75 confirmed at 0.75, finds it still on top of a heap
where `y` sits at a stale 0.50, and takes `z`. Then neither `x` nor `y` fits.

```
correct    a, y    105 tokens    value 90     (also the exact optimum here)
cached     a, z     80 tokens    value 70
```

Nothing throws. Every invariant lazy greedy checks still holds. The result is
just worse than the plain greedy it was supposed to be a fast version of, which
is the hardest kind of bug to notice, because the fast path is the one you ship
and the slow path is the one you deleted.

### The fix

Stop caching the ratio. Bound its halves separately, with a different bound for
each:

- **Numerator:** the last gain computed for this snippet. Marginal value only
  falls, so this is a real upper bound on every later gain.
- **Denominator:** `costFloor`, the least this snippet can cost in any pack
  whatsoever. It is its own framing, the body tokens no other candidate
  contains, and any shared region or document header no sibling can pay for.
  Computed once during validation, from the whole candidate pool.

`gain / costFloor` is above the true density in every future round, whatever the
costs do. It is looser than a cached density, so it prunes less and the search
does more work than classic CELF would. It is never wrong. A round stops
examining candidates when the next bound falls strictly below the best true
density found so far, and ties are deliberately not skipped, because a tie on
density is settled by score and then by id and could go either way.

Two smaller things fall out of the same reasoning:

**Examined candidates are held out of the heap until the round ends.** Pushing a
refreshed entry straight back would let it climb to the top and be examined
again, forever, since its bound sits above its true density whenever its floor
sits below its real marginal cost.

**A snippet that does not fit is dropped for the rest of the search**, which is
sound, but not for the usual reason. Its marginal cost is not fixed, it falls.
What is fixed is that `cost(pack + snippet)` only grows as the pack grows, and
that total is what the budget is compared against.

If you would rather not take any of this on faith, `audit: true` runs the
exhaustive search alongside the lazy one and throws if the two ever disagree.
The test suite runs it over 150 random instances with sharing and document
headers.

## Comparisons are cross multiplied, never divided

`a/b` against `c/d` is compared as `a*d` against `c*b`. Costs are integers, so
two mathematically equal densities compare exactly equal, and the lazy path and
the exhaustive path resolve ties identically instead of drifting apart by a
rounding bit. Ties fall through to retrieval score and then to id, which is a
total order, so the returned set is a function of the pool and not of the order
you happened to pass it in.

## What it refuses

Token arithmetic is the one thing that has to be trustworthy, so anything
ambiguous is an error with a code on it rather than a guess:

- A shared region declared as 30 tokens by one snippet and 25 by another. It is
  one piece of text charged once, so it cannot have two sizes.
- Shared regions that total more than the snippet holding them, which would
  charge the budget a negative cost.
- A snippet with no `concepts` array. Coverage cannot be inferred from text, and
  a snippet whose concept set is unknown has an unknown value. Pass
  `concepts: []` if it genuinely covers nothing you track.
- A concept missing from `conceptWeights` once you supply weights. A guessed
  weight quietly changes what the pack is optimised for.
- `perDocTokens` above zero while some snippet has no `docId`.
- `redundancyCredit` at 1 or above, which removes the diminishing returns every
  guarantee here depends on.
- Duplicate snippet ids, fractional token counts, NaN scores, negative weights.

## Known limitations

**No approximation ratio is claimed.** `max(greedy, seeded)` is the standard
guard, and for the constant cost case it buys a factor of `(1 - 1/e)/2`. The
proof of that bound assumes costs are additive over the chosen set. They are not
here, by design. What survives is the guard's other property, which holds
unconditionally: the result is never worse than the best single snippet that
fits. The partial enumeration variant that reaches `1 - 1/e` is not implemented.

**It cannot tell you two snippets say the same thing.** Concepts are your input.
If you label two paraphrases with different concepts, both get packed and both
count. Deciding what a snippet covers is the interesting half of the problem and
it is not in here.

**The dedup model is a claim you make, not one it verifies.** If you declare a
shared region and your renderer does not actually emit it once, the totals are
fiction. The same goes for `perSnippetTokens` and `perDocTokens`.

**Token accounting is a sum over parts.** Tokenizers are not perfectly additive
across a join, so the assembled string can differ from `result.tokens` by a
small amount. Keep a little headroom, or measure the final string and adjust.

**Laziness helps less than classic CELF.** `costFloor` can sit far below a
snippet's real marginal cost, and the looser the floor, the more candidates each
round has to examine. `result.stats` reports evaluations against the exhaustive
ceiling so you can see what pruning you are getting.

**Nothing here optimises reading order or coherence.** The result is a set. Its
order is selection order, or input order with `order: 'input'`.

## Test

```bash
npm install
npm test   # 104 tests: the guard, costs that fall mid search, validation, brute force comparison, adapters
```

The suite includes an independent reimplementation of the cost model, a brute
force optimum for small pools, and the two naive algorithms this module exists
to avoid, so the failures described above are asserted rather than described.

## License

MIT
