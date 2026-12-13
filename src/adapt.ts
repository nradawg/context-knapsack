/**
 * Turn what retrievers and agent loops actually hand back into `Snippet`s.
 *
 * `pack` wants an id, a token count, and a concept list. Nothing a real
 * pipeline produces has that shape, so every caller ends up writing the same
 * mapping by hand. This is that mapping, for the shapes that turn up most:
 *
 *   - plain objects: `{ id?, text | content | pageContent | page_content, score?, docId?, metadata? }`
 *   - LangChain documents, and the `[document, score]` pairs that
 *     `similaritySearchWithScore` returns
 *   - LlamaIndex `NodeWithScore`: `{ node: { id_, text, metadata }, score }`
 *   - OpenAI file search results: `{ file_id, filename, score, text }` or with
 *     `content: [{ type: 'text', text }]`
 *   - Anthropic `search_result` and `document` content blocks
 *   - Anthropic `tool_result` blocks, which are opened up: nested search
 *     results become one snippet each, plain text becomes one snippet
 *
 * It keeps the two rules the rest of the module has. There is still no
 * tokenizer in here, so `countTokens` is required. And concepts are still
 * yours, so `concepts` is required, either as a function or as the name of a
 * metadata field that already holds them.
 */

import { KnapsackError, type Snippet } from './model.js';

/** A snippet that still carries its text, so the pack can be rendered. */
export interface AdaptedSnippet extends Snippet {
  readonly text: string;
}

export interface AdaptOptions {
  /** Your tokenizer. Must return a whole number that is zero or greater. */
  readonly countTokens: (text: string) => number;
  /**
   * What a snippet covers. A function of the text and its metadata, or the
   * name of a metadata field holding an array of strings.
   */
  readonly concepts:
    | string
    | ((text: string, metadata: Readonly<Record<string, unknown>>, source: unknown) => readonly string[]);
}

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Joins the text parts of a provider content array, or returns a string as is. */
function textOf(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') parts.push(part);
    else if (isRec(part) && typeof part.text === 'string') parts.push(part.text);
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

interface Found {
  id?: string;
  text: string;
  score?: number;
  docId?: string;
  metadata: Rec;
  source: unknown;
}

function find(raw: unknown, where: string, out: Found[]): void {
  // LangChain similaritySearchWithScore: [document, score]
  if (Array.isArray(raw) && raw.length === 2 && isRec(raw[0]) && typeof raw[1] === 'number') {
    const before = out.length;
    find(raw[0], where, out);
    for (let i = before; i < out.length; i++) {
      const found = out[i];
      if (found !== undefined && found.score === undefined) found.score = raw[1];
    }
    return;
  }
  if (!isRec(raw)) {
    throw new KnapsackError('INVALID_INPUT', `${where} is not a shape this adapter knows. It must be an object with text in it, or a [document, score] pair. Map it to a Snippet yourself if it is something else.`);
  }

  // Anthropic tool_result: open it up.
  if (raw.type === 'tool_result') {
    const content = raw.content;
    if (Array.isArray(content) && content.some((block) => isRec(block) && (block.type === 'search_result' || block.type === 'document'))) {
      content.forEach((block, i) => {
        if (isRec(block) && (block.type === 'search_result' || block.type === 'document')) find(block, `${where}.content[${i}]`, out);
      });
      return;
    }
    const text = textOf(content);
    if (text === undefined) {
      throw new KnapsackError('INVALID_INPUT', `${where} is a tool_result with no text in it, so there is nothing to pack. Filter it out before adapting.`);
    }
    out.push({ id: str(raw.tool_use_id), text, metadata: {}, source: raw });
    return;
  }

  const node = isRec(raw.node) ? raw.node : undefined; // LlamaIndex NodeWithScore
  const body = node ?? raw;
  const metadata = isRec(body.metadata) ? body.metadata : isRec(raw.metadata) ? raw.metadata : {};

  let text: string | undefined;
  if (raw.type === 'document' && isRec(raw.source)) {
    text = typeof raw.source.data === 'string' && raw.source.type === 'text' ? raw.source.data : textOf(raw.source.content);
  } else {
    text =
      (typeof body.text === 'string' ? body.text : undefined) ??
      (typeof body.pageContent === 'string' ? body.pageContent : undefined) ??
      (typeof body.page_content === 'string' ? body.page_content : undefined) ??
      textOf(body.content);
  }
  if (text === undefined) {
    throw new KnapsackError('INVALID_INPUT', `${where} has no text this adapter can find. It looks for text, pageContent, page_content, content, node.text, or an Anthropic document source. Map it to a Snippet yourself if the text lives somewhere else.`);
  }

  const docId =
    str(raw.docId) ??
    str(body.ref_doc_id) ??
    str(raw.file_id) ??
    (raw.type === 'search_result' ? str(raw.source) : undefined) ??
    str(metadata.source) ??
    str(metadata.file_name) ??
    str(metadata.filename) ??
    str(raw.filename) ??
    (raw.type === 'document' ? str(raw.title) : undefined);

  out.push({
    id: str(body.id) ?? str(body.id_) ?? str(raw.id),
    text,
    score: num(raw.score) ?? num(metadata.score),
    docId,
    metadata,
    source: raw,
  });
}

/**
 * Convert retrieval results into snippets `pack` accepts.
 *
 * Ids are taken from the input when it has one. Otherwise they are generated
 * as `<docId>#<n>` or `#<n>`, where n is the position in the flattened input,
 * so generated ids are stable for a given input order. Each returned snippet
 * keeps its `text`, and `pack` ignores the extra field.
 */
export function fromRetrieved(items: readonly unknown[], options: AdaptOptions): AdaptedSnippet[] {
  if (!Array.isArray(items)) {
    throw new KnapsackError('INVALID_INPUT', 'fromRetrieved expects an array of retrieval results.');
  }
  if (!isRec(options) || typeof options.countTokens !== 'function') {
    throw new KnapsackError('INVALID_OPTION', 'fromRetrieved needs a countTokens function. This module has no tokenizer and will not estimate a count, so pass the one you will send the pack through.');
  }
  const conceptsOption = options.concepts;
  if (typeof conceptsOption !== 'function' && (typeof conceptsOption !== 'string' || conceptsOption.length === 0)) {
    throw new KnapsackError('INVALID_OPTION', 'fromRetrieved needs a concepts option: a function returning the concepts a snippet covers, or the name of a metadata field that holds them. Coverage cannot be inferred from text.');
  }

  const found: Found[] = [];
  items.forEach((item, i) => find(item, `items[${i}]`, found));

  return found.map((entry, n) => {
    const id = entry.id ?? `${entry.docId ?? ''}#${n}`;
    const tokens = options.countTokens(entry.text);
    if (typeof tokens !== 'number' || !Number.isInteger(tokens) || tokens < 0) {
      throw new KnapsackError('INVALID_TOKEN_COUNT', `countTokens returned ${String(tokens)} for snippet ${JSON.stringify(id)}. It must return a whole number of tokens that is zero or greater.`);
    }
    const concepts = typeof conceptsOption === 'function' ? conceptsOption(entry.text, entry.metadata, entry.source) : entry.metadata[conceptsOption];
    if (!Array.isArray(concepts) || concepts.some((concept) => typeof concept !== 'string')) {
      const from = typeof conceptsOption === 'function' ? 'The concepts function returned' : `metadata[${JSON.stringify(conceptsOption)}] is`;
      throw new KnapsackError('MISSING_CONCEPTS', `${from} something other than an array of strings for snippet ${JSON.stringify(id)}. A snippet whose concept set is unknown has an unknown value. Return [] if it covers nothing you track.`);
    }
    return {
      id,
      tokens,
      concepts: [...new Set(concepts as string[])],
      ...(entry.docId !== undefined ? { docId: entry.docId } : {}),
      ...(entry.score !== undefined ? { score: entry.score } : {}),
      text: entry.text,
    };
  });
}

/** Parse a JSONL export (one JSON value per line, blank lines ignored). */
export function parseJsonl(text: string): unknown[] {
  const out: unknown[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.trim().length === 0) return;
    try {
      out.push(JSON.parse(line));
    } catch (error) {
      throw new KnapsackError('INVALID_INPUT', `Line ${i + 1} of the JSONL input is not valid JSON: ${(error as Error).message}`);
    }
  });
  return out;
}
