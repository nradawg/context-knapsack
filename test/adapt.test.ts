import { describe, expect, it } from 'vitest';
import { KnapsackError, fromRetrieved, pack, parseJsonl } from '../src/index.js';

const countTokens = (text: string): number => text.split(/\s+/).filter(Boolean).length;
const byTag = { countTokens, concepts: 'tags' } as const;

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(KnapsackError);
    return (error as KnapsackError).code;
  }
  throw new Error('expected the call to throw and it did not');
}

describe('fromRetrieved', () => {
  it('maps a plain object', () => {
    const [s] = fromRetrieved([{ id: 'a', text: 'one two three', score: 0.5, docId: 'd', metadata: { tags: ['x'] } }], byTag);
    expect(s).toEqual({ id: 'a', tokens: 3, concepts: ['x'], docId: 'd', score: 0.5, text: 'one two three' });
  });

  it('maps a LangChain document and takes docId from metadata.source', () => {
    const [s] = fromRetrieved([{ pageContent: 'refunds take ten days', metadata: { source: 'faq.md', tags: ['refund'] } }], byTag);
    expect(s).toMatchObject({ id: 'faq.md#0', tokens: 4, concepts: ['refund'], docId: 'faq.md' });
    expect(s?.score).toBeUndefined();
  });

  it('maps a LangChain [document, score] pair and python style page_content', () => {
    const [s] = fromRetrieved([[{ page_content: 'a b', metadata: { tags: [] } }, 0.25]], byTag);
    expect(s).toMatchObject({ id: '#0', tokens: 2, score: 0.25, concepts: [] });
  });

  it('maps a LlamaIndex NodeWithScore', () => {
    const [s] = fromRetrieved([{ node: { id_: 'n1', text: 'a b c d', metadata: { file_name: 'x.pdf', tags: ['k'] } }, score: 0.9 }], byTag);
    expect(s).toMatchObject({ id: 'n1', tokens: 4, docId: 'x.pdf', score: 0.9, concepts: ['k'] });
  });

  it('maps OpenAI file search results in both layouts', () => {
    const out = fromRetrieved(
      [
        { file_id: 'file_1', filename: 'a.md', score: 0.7, text: 'alpha beta' },
        { file_id: 'file_1', filename: 'a.md', score: 0.6, content: [{ type: 'text', text: 'gamma' }, { type: 'text', text: 'delta' }] },
      ],
      { countTokens, concepts: (text) => text.split(/\s+/) },
    );
    expect(out.map((s) => s.id)).toEqual(['file_1#0', 'file_1#1']);
    expect(out[1]).toMatchObject({ docId: 'file_1', tokens: 2, concepts: ['gamma', 'delta'], text: 'gamma\ndelta' });
  });

  it('maps Anthropic search_result and document blocks', () => {
    const out = fromRetrieved(
      [
        { type: 'search_result', source: 'https://example.com/a', title: 'A', content: [{ type: 'text', text: 'one two' }] },
        { type: 'document', title: 'Manual', source: { type: 'text', media_type: 'text/plain', data: 'three four five' } },
      ],
      { countTokens, concepts: () => ['c'] },
    );
    expect(out[0]).toMatchObject({ docId: 'https://example.com/a', tokens: 2 });
    expect(out[1]).toMatchObject({ docId: 'Manual', tokens: 3, text: 'three four five' });
  });

  it('opens an Anthropic tool_result into its search results', () => {
    const out = fromRetrieved(
      [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: [
            { type: 'search_result', source: 's1', title: 't', content: [{ type: 'text', text: 'a' }] },
            { type: 'search_result', source: 's2', title: 't', content: [{ type: 'text', text: 'b c' }] },
          ],
        },
        { type: 'tool_result', tool_use_id: 'toolu_2', content: 'plain text result' },
      ],
      { countTokens, concepts: () => [] },
    );
    expect(out.map((s) => [s.id, s.tokens])).toEqual([['s1#0', 1], ['s2#1', 2], ['toolu_2', 3]]);
  });

  it('removes repeated concepts so pack does not reject the snippet', () => {
    const [s] = fromRetrieved([{ id: 'a', text: 'x', metadata: { tags: ['k', 'k'] } }], byTag);
    expect(s?.concepts).toEqual(['k']);
  });

  it('produces snippets pack accepts, text field included', () => {
    const snippets = fromRetrieved(
      [
        { pageContent: 'refund window is thirty days', metadata: { source: 'a', tags: ['refund-window'] } },
        { pageContent: 'refunds are accepted for thirty days', metadata: { source: 'b', tags: ['refund-window'] } },
        { pageContent: 'send returns to the depot', metadata: { source: 'c', tags: ['return-address'] } },
      ],
      byTag,
    );
    const result = pack(snippets, { budget: 10, audit: true });
    expect(result.ids).toEqual(['a#0', 'c#2']);
    expect(result.covered.slice().sort()).toEqual(['refund-window', 'return-address']);
    const texts = result.ids.map((id) => snippets.find((s) => s.id === id)?.text);
    expect(texts).toEqual(['refund window is thirty days', 'send returns to the depot']);
  });

  it('refuses a missing tokenizer, a missing concepts option, and bad returns', () => {
    const item = { id: 'a', text: 'x', metadata: {} };
    expect(codeOf(() => fromRetrieved([item], { concepts: 'tags' } as never))).toBe('INVALID_OPTION');
    expect(codeOf(() => fromRetrieved([item], { countTokens } as never))).toBe('INVALID_OPTION');
    expect(codeOf(() => fromRetrieved([item], byTag))).toBe('MISSING_CONCEPTS');
    expect(codeOf(() => fromRetrieved([item], { countTokens: () => 1.5, concepts: () => [] }))).toBe('INVALID_TOKEN_COUNT');
  });

  it('refuses shapes with no text instead of guessing', () => {
    expect(codeOf(() => fromRetrieved([{ id: 'a' }], byTag))).toBe('INVALID_INPUT');
    expect(codeOf(() => fromRetrieved(['just a string'], byTag))).toBe('INVALID_INPUT');
    expect(codeOf(() => fromRetrieved([{ type: 'tool_result', tool_use_id: 't', content: [] }], byTag))).toBe('INVALID_INPUT');
    expect(codeOf(() => fromRetrieved('nope' as never, byTag))).toBe('INVALID_INPUT');
  });
});

describe('parseJsonl', () => {
  it('parses lines, skips blanks, and feeds fromRetrieved', () => {
    const rows = parseJsonl('{"id":"a","text":"one two","metadata":{"tags":["x"]}}\n\n{"id":"b","text":"three","metadata":{"tags":["y"]}}\r\n');
    expect(fromRetrieved(rows, byTag).map((s) => s.id)).toEqual(['a', 'b']);
  });

  it('names the line that failed', () => {
    expect(() => parseJsonl('{"a":1}\nnot json')).toThrow(/Line 2/);
    expect(codeOf(() => parseJsonl('{'))).toBe('INVALID_INPUT');
  });
});
