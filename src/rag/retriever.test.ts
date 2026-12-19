import { describe, it, expect } from 'vitest';
import { RagRetriever } from './retriever';
import { l2Normalize, MemoryVectorStore } from './vector-store';
import type { EmbeddingProvider } from './embeddings';
import type { RagConfig, RagDocumentMeta, RagEmbeddedChunk } from './types';

function makeConfig(overrides: Partial<RagConfig> = {}): RagConfig {
  return {
    baseUrl: '/api/omlx/v1',
    embeddingModel: 'test-embed',
    moduleTopK: 4,
    codexTopK: 2,
    maxContextTokens: 2000,
    ...overrides,
  };
}

function makeDoc(partial: Partial<RagDocumentMeta> & Pick<RagDocumentMeta, 'id' | 'title' | 'category'>): RagDocumentMeta {
  return {
    sha256: `${partial.id}-hash`,
    fileName: `${partial.id}.pdf`,
    mimeType: 'application/pdf',
    provider: 'local',
    pageCount: 10,
    chunkCount: 1,
    sizeBytes: 1024,
    embeddingModel: 'test-embed',
    embeddingDimensions: 3,
    indexedAt: Date.now(),
    ...partial,
  };
}

describe('RagRetriever (Hybrid RRF + Spoiler Shield)', () => {
  it('strictly enforces Spoiler Shield in Player-Safe mode (gmMode=false)', async () => {
    const store = new MemoryVectorStore();
    await store.putDocument(
      makeDoc({ id: 'psg', title: "Player's Survival Guide", category: 'rules' }),
      [
        {
          id: 'psg:c0',
          docId: 'psg',
          index: 0,
          page: 12,
          text: 'When you take Stress, roll a Panic Check on 1d20.',
          tokenEstimate: 20,
          embedding: l2Normalize([1, 0, 0]),
        },
      ],
    );
    await store.putDocument(
      makeDoc({ id: 'ucr', title: 'Unconfirmed Contact Reports', category: 'warden' }),
      [
        {
          id: 'ucr:c0',
          docId: 'ucr',
          index: 0,
          page: 33,
          text: 'The Carc shriek triggers an immediate Panic Check with disadvantage.',
          tokenEstimate: 20,
          embedding: l2Normalize([1, 0, 0]),
        },
      ],
    );
    await store.putDocument(
      makeDoc({ id: 'abh', title: 'Another Bug Hunt', category: 'module' }),
      [
        {
          id: 'abh:c0',
          docId: 'abh',
          index: 0,
          page: 5,
          text: 'Secret GM twist: Dr. Edem is already infected and triggers a Panic Check.',
          tokenEstimate: 20,
          embedding: l2Normalize([1, 0, 0]),
        },
      ],
    );

    const mockProvider: EmbeddingProvider = {
      embedTexts: async () => ({ vectors: [], model: 'test-embed', dimensions: 3 }),
      embedQuery: async () => ({ vector: l2Normalize([1, 0, 0]), model: 'test-embed', dimensions: 3 }),
      listModels: async () => ['test-embed'],
    };

    const retriever = new RagRetriever(store, () => makeConfig(), () => mockProvider);

    // Player-Safe mode MUST exclude warden & module even if explicitly requested in categories
    const playerRes = await retriever.search({
      query: 'Panic Check Carc Edem',
      gmMode: false,
      categories: ['rules', 'warden', 'module'],
    });
    expect(playerRes.mode).toBe('hybrid');
    expect(playerRes.results).toHaveLength(1);
    expect(playerRes.results[0].doc.id).toBe('psg');

    // Unlocking GM Mode reveals all 3 documents
    const gmRes = await retriever.search({
      query: 'Panic Check Carc Edem',
      gmMode: true,
    });
    expect(gmRes.results).toHaveLength(3);
  });

  it('boosts active scenario chunks in anthology modules and falls back gracefully to BM25 when embeddings are offline', async () => {
    const store = new MemoryVectorStore();
    const abhDoc = makeDoc({
      id: 'abh',
      title: 'Another Bug Hunt',
      category: 'module',
      scenarios: [
        { id: 'scenario-1', number: '1', title: 'Scenario 1: Distress Signals', description: 'Greta Base' },
        { id: 'scenario-4', number: '4', title: 'Scenario 4: Extraction', description: 'Storm' },
      ],
    });
    const chunks: RagEmbeddedChunk[] = [
      {
        id: 'abh:c0',
        docId: 'abh',
        index: 0,
        page: 4,
        scenarioId: 'scenario-1',
        text: 'Airlock door leads into the dark communications room.',
        tokenEstimate: 15,
        embedding: l2Normalize([0, 1, 0]),
      },
      {
        id: 'abh:c1',
        docId: 'abh',
        index: 1,
        page: 41,
        scenarioId: 'scenario-4',
        text: 'Airlock door leads into the final storm bunker communications room.',
        tokenEstimate: 15,
        embedding: l2Normalize([0, 1, 0]),
      },
    ];
    await store.putDocument(abhDoc, chunks);

    const offlineProvider: EmbeddingProvider = {
      embedTexts: async () => {
        throw new Error('ECONNREFUSED');
      },
      embedQuery: async () => {
        throw new Error('ECONNREFUSED');
      },
      listModels: async () => [],
    };

    const retriever = new RagRetriever(store, () => makeConfig(), () => offlineProvider);
    const res = await retriever.search({
      query: 'airlock communications room',
      gmMode: true,
      boostDocId: 'abh',
      boostScenarioId: 'scenario-1',
    });

    expect(res.mode).toBe('lexical');
    expect(res.warning).toContain('BM25 lexical');
    expect(res.results[0].chunk.scenarioId).toBe('scenario-1');
  });
});
