import type { RagChunk } from './types';

// ─── Pure TypeScript BM25 Lexical Scorer ─────────────────────────────────────
// Captures exact Mothership proper nouns, room codes ("3B", "Greta Base",
// "Carc", "d100", "Panic Table") that dense embeddings alone can blur.

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'from',
  'had', 'has', 'have', 'he', 'her', 'his', 'i', 'in', 'into', 'is', 'it',
  'its', 'me', 'my', 'of', 'on', 'or', 'our', 'she', 'so', 'that', 'the',
  'their', 'them', 'then', 'there', 'these', 'they', 'this', 'to', 'up',
  'us', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who',
  'will', 'with', 'you', 'your',
]);

/**
 * Tokenize text preserving alphanumeric RPG codes (e.g. "3b", "d100", "1e", "samsa", "vi").
 */
export function tokenize(text: string): string[] {
  const raw = text.toLowerCase().match(/[a-z0-9]+/g);
  if (!raw) return [];
  const tokens: string[] = [];
  for (const tok of raw) {
    if (tok.length <= 1 && !/^\d$/.test(tok)) continue;
    if (STOPWORDS.has(tok)) continue;
    tokens.push(tok);
  }
  return tokens;
}

export interface Bm25ScoreItem {
  chunkId: string;
  score: number;
}

/**
 * Score a set of chunks against a natural-language query using Okapi BM25.
 * Returns a map from chunkId -> non-negative BM25 score.
 */
export function scoreChunksBm25(
  query: string,
  chunks: readonly RagChunk[],
  options: { k1?: number; b?: number } = {},
): Map<string, number> {
  const k1 = options.k1 ?? 1.5;
  const b = options.b ?? 0.75;
  const scores = new Map<string, number>();

  const queryTerms = Array.from(new Set(tokenize(query)));
  if (queryTerms.length === 0 || chunks.length === 0) {
    return scores;
  }

  const N = chunks.length;
  const docTermFreqs: Array<Map<string, number>> = new Array(N);
  const docLengths: number[] = new Array(N);
  const docFreq = new Map<string, number>();
  let totalLength = 0;

  for (let i = 0; i < N; i++) {
    const chunk = chunks[i];
    const textWithHeading = chunk.heading ? `${chunk.heading} ${chunk.text}` : chunk.text;
    const tokens = tokenize(textWithHeading);
    docLengths[i] = tokens.length;
    totalLength += tokens.length;

    const tf = new Map<string, number>();
    for (const tok of tokens) {
      tf.set(tok, (tf.get(tok) || 0) + 1);
    }
    docTermFreqs[i] = tf;

    for (const term of queryTerms) {
      if (tf.has(term)) {
        docFreq.set(term, (docFreq.get(term) || 0) + 1);
      }
    }
  }

  const avgdl = totalLength / N || 1;

  // Precompute Robertson-Sparck Jones IDF
  const idf = new Map<string, number>();
  for (const term of queryTerms) {
    const df = docFreq.get(term) || 0;
    if (df > 0) {
      idf.set(term, Math.log(1 + (N - df + 0.5) / (df + 0.5)));
    }
  }

  for (let i = 0; i < N; i++) {
    const tf = docTermFreqs[i];
    const dl = docLengths[i];
    if (dl === 0) continue;

    let score = 0;
    for (const term of queryTerms) {
      const freq = tf.get(term);
      if (!freq) continue;
      const termIdf = idf.get(term);
      if (!termIdf) continue;

      const numerator = freq * (k1 + 1);
      const denominator = freq + k1 * (1 - b + b * (dl / avgdl));
      score += termIdf * (numerator / denominator);
    }

    if (score > 0) {
      scores.set(chunks[i].id, score);
    }
  }

  return scores;
}
