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

  it('retrieves garage encounter + adjacent split chunk without previous-room narration pollution AND pins global radio/Shriek hazard', async () => {
    const store = new MemoryVectorStore();
    const abhDoc = makeDoc({
      id: 'abh',
      title: 'Another Bug Hunt',
      category: 'module',
      scenarios: [
        { id: 'scenario-1', number: '1', title: 'Scenario 1: Distress Signals', description: 'Greta Base' },
        { id: 'scenario-2', number: '2', title: 'Scenario 2: Heron Station', description: 'Reactor' },
      ],
    });

    const chunks: RagEmbeddedChunk[] = [
      {
        id: 'abh:c0',
        docId: 'abh',
        index: 0,
        page: 2,
        scenarioId: 'scenario-1',
        text: 'Scenario 1: Distress Signals — Greta Base Overview. The colony on Samsa VI went dark during a monsoon storm. Marines were dispatched to investigate.',
        tokenEstimate: 35,
      },
      {
        id: 'abh:c1',
        docId: 'abh',
        index: 1,
        page: 3,
        scenarioId: 'scenario-1',
        text: 'GLOBAL HAZARD — THE SHRIEK: Whenever the crew uses a radio or comms transmission on Samsa VI, the alien signal triggers the Shriek, forcing a Sanity Save and spreading infection.',
        tokenEstimate: 40,
      },
      {
        id: 'abh:c2',
        docId: 'abh',
        index: 2,
        page: 5,
        scenarioId: 'scenario-1',
        text: 'AIRLOCK & PERIMETER: Flickering amber floodlights illuminate the storm-lashed airlock bulkhead, muddy bootprints, and rusted security terminal.',
        tokenEstimate: 35,
      },
      {
        id: 'abh:c3',
        docId: 'abh',
        index: 3,
        page: 8,
        // Intentionally mis-tagged as scenario-2 to verify gentle boost does not bury direct room hit
        scenarioId: 'scenario-2',
        text: '4. GARAGE: Heavy hydraulic blast doors stand ajar. Inside sits an abandoned utility crawler and tool benches slick with oil.',
        tokenEstimate: 30,
      },
      {
        id: 'abh:c4',
        docId: 'abh',
        index: 4,
        page: 8,
        scenarioId: 'scenario-2',
        text: 'At the rear of the bay, an infected colonist with trembling hands is frantically digging a deep pit beneath the workbench, muttering about the hive.',
        tokenEstimate: 35,
      },
    ];
    await store.putDocument(abhDoc, chunks);

    const retriever = new RagRetriever(
      store,
      () => makeConfig({ baseUrl: '', embeddingModel: '', moduleTopK: 5, codexTopK: 0, maxContextTokens: 2400 }),
    );

    const fakeGameState = {
      id: 'g1',
      timestamp: Date.now(),
      crew: [],
      ship: { name: 'USC Nostromo', hullIntegrity: 10, maxHullIntegrity: 10, systems: {} as never },
      adventure: {
        id: 'adv-abh',
        title: 'Another Bug Hunt',
        description: '',
        tone: 'horror' as const,
        setting: 'planet_surface' as const,
        recommendedCrewSize: 4,
        selectedScenarioId: 'scenario-1',
        acts: [
          {
            id: 'act-1',
            title: 'Scenario 1: Distress Signals',
            description: 'Greta Base',
            scenes: [
              {
                id: 'scene-1',
                title: 'Airlock',
                location: 'Airlock & Perimeter',
                description: '',
                encounters: [],
                npcs: [],
                clues: [],
              },
            ],
          },
        ],
      },
      adventureProgress: {
        currentActId: 'act-1',
        currentSceneId: 'scene-1',
        completedScenes: [],
        discoveredClues: [],
      },
      narrativeState: '',
      playerActions: [],
    };

    // Turn A: Player enters the garage while recentNarration is heavy airlock/storm prose
    const garageTurn = await retriever.retrieveForWardenTurn({
      action: 'I head into the garage',
      gameState: fakeGameState,
      activeModuleDocId: 'abh',
      recentNarration:
        'The storm-lashed airlock bulkhead groans under the monsoon rain. Flickering amber floodlights shine across muddy bootprints and the rusted security terminal outside the airlock perimeter.',
    });

    // Garage chunk MUST be top action hit, adjacent chunk c4 (infected colonist digging a pit) MUST be expanded,
    // AND global Shriek hazard MUST be pinned!
    expect(garageTurn.moduleResults[0].chunk.id).toBe('abh:c3');
    expect(garageTurn.allResults.some((r) => r.chunk.id === 'abh:c4')).toBe(true);
    expect(garageTurn.pinnedModuleResults.some((r) => r.chunk.id === 'abh:c1')).toBe(true);

    // Turn B: Player keys comms without saying the word "Shriek"
    const radioTurn = await retriever.retrieveForWardenTurn({
      action: 'I use my radio to hail the dropship a second time',
      gameState: fakeGameState,
      activeModuleDocId: 'abh',
    });
    expect(radioTurn.allResults.some((r) => r.chunk.text.includes('THE SHRIEK'))).toBe(true);
  });
});
