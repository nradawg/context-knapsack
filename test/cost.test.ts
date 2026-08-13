import { describe, expect, it } from 'vitest';
import { measure, pack, type Snippet } from '../src/index.js';
import { directMeasure, mulberry32, randomInstance } from './helpers.js';

describe('measure', () => {
  it('is zero for an empty set', () => {
    expect(measure([])).toEqual({ tokens: 0, value: 0, covered: [] });
  });

  it('sums plain bodies when nothing is shared', () => {
    const snippets: Snippet[] = [
      { id: 'a', tokens: 10, concepts: ['x'] },
      { id: 'b', tokens: 25, concepts: ['y'] },
    ];
    expect(measure(snippets).tokens).toBe(35);
  });

  it('charges a shared region once, not once per snippet', () => {
    const snippets: Snippet[] = [
      { id: 'a', tokens: 100, concepts: ['x'], shares: [{ id: 'r', tokens: 80 }] },
      { id: 'b', tokens: 100, concepts: ['y'], shares: [{ id: 'r', tokens: 80 }] },
    ];
    expect(measure(snippets).tokens).toBe(120);
    expect(measure([snippets[0]!]).tokens).toBe(100);
  });

  it('charges a region shared by three snippets once', () => {
    const share = [{ id: 'r', tokens: 50 }];
    const snippets: Snippet[] = [
      { id: 'a', tokens: 60, concepts: ['x'], shares: share },
      { id: 'b', tokens: 70, concepts: ['y'], shares: share },
      { id: 'c', tokens: 80, concepts: ['z'], shares: share },
    ];
    expect(measure(snippets).tokens).toBe(10 + 20 + 30 + 50);
  });

  it('charges per snippet framing once per snippet', () => {
    const snippets: Snippet[] = [
      { id: 'a', tokens: 10, concepts: ['x'] },
      { id: 'b', tokens: 10, concepts: ['y'] },
    ];
    expect(measure(snippets, { perSnippetTokens: 7 }).tokens).toBe(34);
  });

  it('charges a document header once per document', () => {
    const snippets: Snippet[] = [
      { id: 'a', tokens: 10, concepts: ['x'], docId: 'd1' },
      { id: 'b', tokens: 10, concepts: ['y'], docId: 'd1' },
      { id: 'c', tokens: 10, concepts: ['z'], docId: 'd2' },
    ];
    expect(measure(snippets, { perDocTokens: 12 }).tokens).toBe(30 + 24);
  });

  it('ignores docId when there is no document charge', () => {
    const snippets: Snippet[] = [
      { id: 'a', tokens: 10, concepts: ['x'], docId: 'd1' },
      { id: 'b', tokens: 10, concepts: ['y'], docId: 'd2' },
    ];
    expect(measure(snippets).tokens).toBe(20);
  });

  it('counts a concept once when redundancyCredit is zero', () => {
    const snippets: Snippet[] = [
      { id: 'a', tokens: 10, concepts: ['x'] },
      { id: 'b', tokens: 10, concepts: ['x'] },
    ];
    expect(measure(snippets).value).toBe(1);
  });

  it('gives partial credit to a second covering', () => {
    const snippets: Snippet[] = [
      { id: 'a', tokens: 10, concepts: ['x'] },
      { id: 'b', tokens: 10, concepts: ['x'] },
    ];
    expect(measure(snippets, { redundancyCredit: 0.5 }).value).toBeCloseTo(1.5, 12);
  });

  it('compounds the credit for a third covering', () => {
    const snippets: Snippet[] = [
      { id: 'a', tokens: 10, concepts: ['x'] },
      { id: 'b', tokens: 10, concepts: ['x'] },
      { id: 'c', tokens: 10, concepts: ['x'] },
    ];
    expect(measure(snippets, { redundancyCredit: 0.5 }).value).toBeCloseTo(1.75, 12);
  });

  it('applies concept weights', () => {
    const snippets: Snippet[] = [{ id: 'a', tokens: 10, concepts: ['x', 'y'] }];
    expect(measure(snippets, { conceptWeights: { x: 3, y: 0.5 } }).value).toBeCloseTo(3.5, 12);
  });

  it('reports covered concepts in sorted order', () => {
    const snippets: Snippet[] = [
      { id: 'a', tokens: 10, concepts: ['z', 'b'] },
      { id: 'b', tokens: 10, concepts: ['a'] },
    ];
    expect(measure(snippets).covered).toEqual(['a', 'b', 'z']);
  });

  it('agrees with an independent implementation over random sets', () => {
    const rng = mulberry32(7);
    for (let trial = 0; trial < 40; trial++) {
      const { snippets, model } = randomInstance(rng, 6);
      const mine = measure(snippets, model);
      const theirs = directMeasure(snippets, model);
      expect(mine.tokens).toBe(theirs.tokens);
      expect(mine.value).toBeCloseTo(theirs.value, 9);
    }
  });
});

describe('marginal cost', () => {
  it('lets a sibling chunk in that would not fit at its standalone size', () => {
    // "b" is 100 tokens on its own and there are only 60 left, but 80 of those
    // tokens are already in the pack because "a" contains the same region.
    const snippets: Snippet[] = [
      { id: 'a', tokens: 100, concepts: ['x'], shares: [{ id: 'r', tokens: 80 }] },
      { id: 'b', tokens: 100, concepts: ['y'], shares: [{ id: 'r', tokens: 80 }] },
    ];
    const result = pack(snippets, { budget: 130 });
    expect(result.ids.sort()).toEqual(['a', 'b']);
    expect(result.tokens).toBe(120);
  });

  it('reports the marginal cost of a dropped snippet, not its standalone cost', () => {
    const snippets: Snippet[] = [
      { id: 'a', tokens: 100, concepts: ['x'], shares: [{ id: 'r', tokens: 80 }] },
      { id: 'b', tokens: 100, concepts: ['y'], shares: [{ id: 'r', tokens: 80 }] },
    ];
    const result = pack(snippets, { budget: 105 });
    expect(result.ids).toEqual(['a']);
    const dropped = result.dropped.find((d) => d.id === 'b');
    expect(dropped?.marginalTokens).toBe(20);
    expect(dropped?.reason).toBe('exceeds-remaining-budget');
  });

  it('drops the document header for a second snippet from the same document', () => {
    const snippets: Snippet[] = [
      { id: 'a', tokens: 10, concepts: ['x'], docId: 'd1' },
      { id: 'b', tokens: 10, concepts: ['y'], docId: 'd1' },
    ];
    const result = pack(snippets, { budget: 100, perDocTokens: 40 });
    expect(result.tokens).toBe(60);
  });

  it('packs the returned set at exactly the cost measure reports', () => {
    const rng = mulberry32(31);
    for (let trial = 0; trial < 30; trial++) {
      const { snippets, model, budget } = randomInstance(rng, 9);
      const result = pack(snippets, { ...model, budget });
      expect(measure(result.snippets, model).tokens).toBe(result.tokens);
    }
  });
});
