import { describe, it, expect } from 'vitest';
import { scoreChunksBm25, tokenize } from './bm25';
import type { RagChunk } from './types';

describe('BM25 lexical scorer', () => {
  it('preserves alphanumeric RPG codes while removing common stopwords', () => {
    const tokens = tokenize('The Marine checks Airlock 3B and rolls d100 on Panic Table');
    expect(tokens).toContain('3b');
    expect(tokens).toContain('d100');
    expect(tokens).toContain('panic');
    expect(tokens).not.toContain('the');
    expect(tokens).not.toContain('and');
  });

  it('ranks exact Mothership proper-noun matches highest', () => {
    const chunks: RagChunk[] = [
      {
        id: 'c1',
        docId: 'd1',
        index: 0,
        text: 'General ship maintenance requires tools and spare hull plating.',
        tokenEstimate: 15,
      },
      {
        id: 'c2',
        docId: 'd1',
        index: 1,
        heading: 'AIRLOCK 3B',
        text: 'Airlock 3B is jammed shut with viscous resin left by a Carc stalker.',
        tokenEstimate: 18,
      },
      {
        id: 'c3',
        docId: 'd1',
        index: 2,
        text: 'The mess hall is empty except for cold coffee mugs.',
        tokenEstimate: 12,
      },
    ];

    const scores = scoreChunksBm25('Airlock 3B Carc', chunks);
    expect(scores.get('c2')).toBeGreaterThan(0);
    expect(scores.get('c1')).toBeUndefined();
    expect(scores.get('c3')).toBeUndefined();
  });
});
