import { describe, it, expect, vi, afterEach } from 'vitest';
import { Warden } from './warden';
import { createNewGame } from '../core/session';
import { createShip } from '../core/ship';
import { RagRetriever } from '../rag/retriever';
import { buildDocIdFromHash, MemoryVectorStore } from '../rag/vector-store';
import type { Adventure } from '../types';
import type { RagConfig } from '../rag/types';

function makeRagConfig(): RagConfig {
  return {
    baseUrl: '',
    embeddingModel: '',
    moduleTopK: 3,
    codexTopK: 2,
    maxContextTokens: 1500,
  };
}

describe('Warden RAG prompt assembly & context window', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('omits raw adventure.sourceText from system prompt and injects ephemeral RAG chunks per turn without bloating history', async () => {
    const store = new MemoryVectorStore();
    const sha256 = 'a'.repeat(64);
    const moduleDocId = buildDocIdFromHash(sha256);

    await store.putDocument(
      {
        id: moduleDocId,
        sha256,
        title: 'Another Bug Hunt',
        fileName: 'Another_Bug_Hunt.pdf',
        mimeType: 'application/pdf',
        category: 'module',
        provider: 'local',
        pageCount: 44,
        chunkCount: 2,
        sizeBytes: 50000,
        indexedAt: Date.now(),
      },
      [
        {
          id: `${moduleDocId}:c0`,
          docId: moduleDocId,
          index: 0,
          page: 6,
          heading: 'GRETA BASE AIRLOCK',
          text: 'The Greta Base airlock seal is corroded by acid ichor and sparks violently.',
          tokenEstimate: 20,
        },
        {
          id: `${moduleDocId}:c1`,
          docId: moduleDocId,
          index: 1,
          page: 30,
          heading: 'HIVE QUEEN LAIR',
          text: 'Deep beneath the mountain sleeps the brood queen.',
          tokenEstimate: 15,
        },
      ],
    );

    await store.putDocument(
      {
        id: 'doc-psg',
        sha256: 'b'.repeat(64),
        title: "Player's Survival Guide",
        fileName: 'PSG.pdf',
        mimeType: 'application/pdf',
        category: 'rules',
        provider: 'local',
        pageCount: 44,
        chunkCount: 1,
        sizeBytes: 40000,
        indexedAt: Date.now(),
      },
      [
        {
          id: 'doc-psg:c0',
          docId: 'doc-psg',
          index: 0,
          page: 18,
          heading: 'ACID & VACUUM HAZARDS',
          text: 'Exposed hull breach or acid spray deals 2d10 damage and forces a Body Save.',
          tokenEstimate: 20,
        },
      ],
    );

    const adventure: Adventure = {
      id: 'adv-1',
      title: 'Another Bug Hunt',
      description: 'Investigate Greta Base.',
      tone: 'horror',
      setting: 'planet_surface',
      recommendedCrewSize: 4,
      sourceText: 'HUGE_RAW_PDF_SENTINEL_SHOULD_NOT_BE_IN_SYSTEM_PROMPT '.repeat(500),
      source: {
        provider: 'local',
        fileName: 'Another_Bug_Hunt.pdf',
        sha256,
        pageCount: 44,
      },
      acts: [
        {
          id: 'act-1',
          title: 'Scenario 1: Distress Signals',
          description: 'Explore Greta Base',
          scenes: [
            {
              id: 'scene-1',
              title: 'Airlock',
              location: 'Greta Base Airlock',
              description: 'Arrival',
              encounters: [],
              npcs: [],
              clues: [],
            },
          ],
        },
      ],
    };

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'Sparks shower off the corroded airlock.' }, finish_reason: 'stop' }],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const retriever = new RagRetriever(store, makeRagConfig);
    const warden = new Warden(
      { baseUrl: 'http://localhost:4000', model: 'test-model' },
      { retriever },
    );
    warden.initialize(adventure);

    const game = createNewGame([], createShip('USC Nostromo'));
    game.adventure = adventure;
    game.adventureProgress.currentActId = 'act-1';
    game.adventureProgress.currentSceneId = 'scene-1';

    const result = await warden.processAction(
      'I inspect the Greta Base airlock seal for acid damage',
      game,
      'Commander',
      'p1',
    );

    expect(result.retrieval?.allResults.length).toBeGreaterThanOrEqual(2);

    // Inspect exact payload sent to LLM
    const sentBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    const systemMsg = sentBody.messages[0].content as string;
    expect(systemMsg).not.toContain('HUGE_RAW_PDF_SENTINEL_SHOULD_NOT_BE_IN_SYSTEM_PROMPT');
    expect(systemMsg).toContain('RETRIEVAL-GROUNDED REFERENCE PROTOCOL');

    // Ephemeral RAG block was injected in this LLM request
    const ragMsg = sentBody.messages.find(
      (m: { role: string; content: string }) =>
        m.role === 'system' && m.content.startsWith('[RETRIEVED GM CONTEXT'),
    );
    expect(ragMsg).toBeDefined();
    expect(ragMsg.content).toContain('acid ichor');
    expect(ragMsg.content).toContain('2d10 damage');

    // Stored history does NOT retain the ephemeral RAG block or repeated GAME STATE
    const storedHistory = warden.getHistory();
    expect(storedHistory.some((m) => m.content.startsWith('[RETRIEVED GM CONTEXT'))).toBe(false);
    expect(storedHistory.some((m) => m.content.includes('acid ichor'))).toBe(false);
    expect(storedHistory.some((m) => m.content.includes('GAME STATE:'))).toBe(false);
    expect(storedHistory).toHaveLength(3); // system + compact user + assistant
  });
});
