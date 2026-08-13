import { describe, expect, it } from 'vitest';
import { KnapsackError, measure, pack, type Snippet } from '../src/index.js';

const one: Snippet = { id: 'a', tokens: 10, concepts: ['x'] };

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(KnapsackError);
    return (error as KnapsackError).code;
  }
  throw new Error('expected the call to throw and it did not');
}

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the call to throw and it did not');
}

describe('budget validation', () => {
  it('refuses a fractional budget', () => {
    expect(codeOf(() => pack([one], { budget: 10.5 }))).toBe('INVALID_BUDGET');
  });

  it('refuses a negative budget', () => {
    expect(codeOf(() => pack([one], { budget: -1 }))).toBe('INVALID_BUDGET');
  });

  it('refuses NaN', () => {
    expect(codeOf(() => pack([one], { budget: Number.NaN }))).toBe('INVALID_BUDGET');
  });

  it('refuses Infinity', () => {
    expect(codeOf(() => pack([one], { budget: Number.POSITIVE_INFINITY }))).toBe('INVALID_BUDGET');
  });

  it('refuses a missing budget rather than picking one', () => {
    expect(codeOf(() => pack([one], {} as { budget: number }))).toBe('INVALID_BUDGET');
  });

  it('says what to pass instead', () => {
    expect(messageOf(() => pack([one], { budget: -1 }))).toContain('reserve for the answer');
  });
});

describe('snippet validation', () => {
  it('refuses duplicate ids', () => {
    const snippets = [one, { id: 'a', tokens: 5, concepts: ['y'] }];
    expect(codeOf(() => pack(snippets, { budget: 100 }))).toBe('DUPLICATE_SNIPPET_ID');
  });

  it('refuses an empty id', () => {
    expect(codeOf(() => pack([{ id: '', tokens: 1, concepts: [] }], { budget: 10 }))).toBe('INVALID_INPUT');
  });

  it('refuses a fractional token count', () => {
    expect(codeOf(() => pack([{ id: 'a', tokens: 1.5, concepts: [] }], { budget: 10 }))).toBe(
      'INVALID_TOKEN_COUNT',
    );
  });

  it('refuses a negative token count', () => {
    expect(codeOf(() => pack([{ id: 'a', tokens: -3, concepts: [] }], { budget: 10 }))).toBe(
      'INVALID_TOKEN_COUNT',
    );
  });

  it('refuses a token count that is a numeric string', () => {
    const bad = [{ id: 'a', tokens: '10' as unknown as number, concepts: [] }];
    expect(codeOf(() => pack(bad, { budget: 10 }))).toBe('INVALID_TOKEN_COUNT');
  });

  it('refuses a snippet with no concepts array instead of assuming none', () => {
    const bad = [{ id: 'a', tokens: 4 } as unknown as Snippet];
    expect(codeOf(() => pack(bad, { budget: 10 }))).toBe('MISSING_CONCEPTS');
  });

  it('accepts an explicitly empty concepts array', () => {
    expect(() => pack([{ id: 'a', tokens: 4, concepts: [] }], { budget: 10 })).not.toThrow();
  });

  it('refuses the same concept twice inside one snippet', () => {
    const bad = [{ id: 'a', tokens: 4, concepts: ['x', 'x'] }];
    expect(codeOf(() => pack(bad, { budget: 10 }))).toBe('DUPLICATE_CONCEPT');
  });

  it('refuses a NaN score', () => {
    const bad = [{ id: 'a', tokens: 4, concepts: [], score: Number.NaN }];
    expect(codeOf(() => pack(bad, { budget: 10 }))).toBe('INVALID_SCORE');
  });

  it('refuses a value that is not an object in the snippets array', () => {
    expect(codeOf(() => pack([null as unknown as Snippet], { budget: 10 }))).toBe('INVALID_INPUT');
  });

  it('refuses snippets that are not an array', () => {
    expect(codeOf(() => pack('nope' as unknown as Snippet[], { budget: 10 }))).toBe('INVALID_INPUT');
  });
});

describe('shared region validation', () => {
  it('refuses two sizes for one region id', () => {
    const snippets = [
      { id: 'a', tokens: 40, concepts: [], shares: [{ id: 'r', tokens: 30 }] },
      { id: 'b', tokens: 40, concepts: [], shares: [{ id: 'r', tokens: 25 }] },
    ];
    expect(codeOf(() => pack(snippets, { budget: 100 }))).toBe('SHARED_REGION_CONFLICT');
  });

  it('names both snippets in the conflict message', () => {
    const snippets = [
      { id: 'a', tokens: 40, concepts: [], shares: [{ id: 'r', tokens: 30 }] },
      { id: 'b', tokens: 40, concepts: [], shares: [{ id: 'r', tokens: 25 }] },
    ];
    const message = messageOf(() => pack(snippets, { budget: 100 }));
    expect(message).toContain('"a"');
    expect(message).toContain('"b"');
  });

  it('refuses regions that total more than the snippet body', () => {
    const snippets = [
      { id: 'a', tokens: 10, concepts: [], shares: [{ id: 'r', tokens: 20 }] },
      { id: 'b', tokens: 30, concepts: [], shares: [{ id: 'r', tokens: 20 }] },
    ];
    expect(codeOf(() => pack(snippets, { budget: 100 }))).toBe('SHARED_REGION_OVERFLOW');
  });

  it('allows regions that exactly equal the body', () => {
    const snippets = [
      { id: 'a', tokens: 20, concepts: ['x'], shares: [{ id: 'r', tokens: 20 }] },
      { id: 'b', tokens: 30, concepts: ['y'], shares: [{ id: 'r', tokens: 20 }] },
    ];
    expect(() => pack(snippets, { budget: 100 })).not.toThrow();
  });

  it('refuses the same region id twice inside one snippet', () => {
    const snippets = [
      {
        id: 'a',
        tokens: 40,
        concepts: [],
        shares: [
          { id: 'r', tokens: 10 },
          { id: 'r', tokens: 10 },
        ],
      },
    ];
    expect(codeOf(() => pack(snippets, { budget: 100 }))).toBe('DUPLICATE_SHARED_REGION');
  });

  it('refuses a fractional region size', () => {
    const snippets = [{ id: 'a', tokens: 40, concepts: [], shares: [{ id: 'r', tokens: 2.5 }] }];
    expect(codeOf(() => pack(snippets, { budget: 100 }))).toBe('INVALID_TOKEN_COUNT');
  });
});

describe('cost model validation', () => {
  it('refuses a zero concept weight', () => {
    const bad = () => pack([{ id: 'a', tokens: 4, concepts: ['x'] }], { budget: 10, conceptWeights: { x: 0 } });
    expect(codeOf(bad)).toBe('INVALID_CONCEPT_WEIGHT');
  });

  it('refuses a negative concept weight', () => {
    const bad = () => pack([{ id: 'a', tokens: 4, concepts: ['x'] }], { budget: 10, conceptWeights: { x: -2 } });
    expect(codeOf(bad)).toBe('INVALID_CONCEPT_WEIGHT');
  });

  it('refuses a concept that has no declared weight', () => {
    const bad = () =>
      pack([{ id: 'a', tokens: 4, concepts: ['x', 'y'] }], { budget: 10, conceptWeights: { x: 1 } });
    expect(codeOf(bad)).toBe('UNKNOWN_CONCEPT');
  });

  it('weights every concept equally when no weights are given', () => {
    const result = pack([{ id: 'a', tokens: 4, concepts: ['x', 'y'] }], { budget: 10 });
    expect(result.value).toBe(2);
  });

  it('refuses conceptWeights that is an array', () => {
    const bad = () =>
      pack([{ id: 'a', tokens: 4, concepts: ['x'] }], {
        budget: 10,
        conceptWeights: [1] as unknown as Record<string, number>,
      });
    expect(codeOf(bad)).toBe('INVALID_OPTION');
  });

  it('refuses a redundancyCredit of 1', () => {
    expect(codeOf(() => pack([one], { budget: 10, redundancyCredit: 1 }))).toBe('INVALID_OPTION');
  });

  it('refuses a negative redundancyCredit', () => {
    expect(codeOf(() => pack([one], { budget: 10, redundancyCredit: -0.1 }))).toBe('INVALID_OPTION');
  });

  it('accepts a redundancyCredit just under 1', () => {
    expect(() => pack([one], { budget: 10, redundancyCredit: 0.999 })).not.toThrow();
  });

  it('refuses a fractional perSnippetTokens', () => {
    expect(codeOf(() => pack([one], { budget: 10, perSnippetTokens: 1.5 }))).toBe('INVALID_OPTION');
  });

  it('refuses a per document charge when a snippet has no docId', () => {
    const snippets = [
      { id: 'a', tokens: 4, concepts: ['x'], docId: 'd1' },
      { id: 'b', tokens: 4, concepts: ['y'] },
    ];
    expect(codeOf(() => pack(snippets, { budget: 100, perDocTokens: 5 }))).toBe('MISSING_DOC_ID');
  });

  it('allows a missing docId when there is no per document charge', () => {
    const snippets = [
      { id: 'a', tokens: 4, concepts: ['x'], docId: 'd1' },
      { id: 'b', tokens: 4, concepts: ['y'] },
    ];
    expect(() => pack(snippets, { budget: 100 })).not.toThrow();
  });

  it('refuses an empty docId', () => {
    const snippets = [{ id: 'a', tokens: 4, concepts: ['x'], docId: '' }];
    expect(codeOf(() => pack(snippets, { budget: 100 }))).toBe('INVALID_INPUT');
  });
});

describe('error surface', () => {
  it('every message is at least two sentences and free of dash characters', () => {
    const failures: Array<() => unknown> = [
      () => pack([one], { budget: -1 }),
      () => pack([one, one], { budget: 10 }),
      () => pack([{ id: 'a', tokens: -1, concepts: [] }], { budget: 10 }),
      () => pack([{ id: 'a', tokens: 4 } as unknown as Snippet], { budget: 10 }),
      () => pack([{ id: 'a', tokens: 4, concepts: ['x', 'x'] }], { budget: 10 }),
      () => pack([{ id: 'a', tokens: 4, concepts: ['x'] }], { budget: 10, conceptWeights: {} }),
      () => pack([{ id: 'a', tokens: 4, concepts: ['x'] }], { budget: 10, conceptWeights: { x: 0 } }),
      () => pack([{ id: 'a', tokens: 4, concepts: [], score: Number.NaN }], { budget: 10 }),
      () => pack([one], { budget: 10, redundancyCredit: 2 }),
      () => pack([{ id: 'a', tokens: 4, concepts: [] }], { budget: 10, perDocTokens: 3 }),
      () =>
        pack(
          [
            { id: 'a', tokens: 40, concepts: [], shares: [{ id: 'r', tokens: 30 }] },
            { id: 'b', tokens: 40, concepts: [], shares: [{ id: 'r', tokens: 25 }] },
          ],
          { budget: 100 },
        ),
      () => pack([{ id: 'a', tokens: 4, concepts: [], shares: [{ id: 'r', tokens: 9 }] }], { budget: 10 }),
    ];
    for (const failure of failures) {
      const message = messageOf(failure);
      expect(message).not.toMatch(/[\u2013\u2014]/);
      expect(message.split('. ').length).toBeGreaterThanOrEqual(2);
    }
  });

  it('errors carry the KnapsackError name', () => {
    try {
      pack([one], { budget: -1 });
    } catch (error) {
      expect((error as Error).name).toBe('KnapsackError');
    }
  });

  it('measure validates with the same rules as pack', () => {
    expect(codeOf(() => measure([{ id: 'a', tokens: 1.5, concepts: [] }]))).toBe('INVALID_TOKEN_COUNT');
  });
});
