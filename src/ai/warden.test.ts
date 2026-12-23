import { describe, it, expect, vi, afterEach } from 'vitest';
import { Warden } from './warden';
import {
  stripFailedCheckSpoilers,
  stripLeakedGmMarkers,
  stripSuggestedOptionsSection,
} from './prompts';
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

  it('retries once when a reasoning model returns empty content and never returns a blank message', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: { content: '', reasoning_content: 'thinking...' },
              finish_reason: 'length',
            },
          ],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: { content: 'Your scanner stays clear, though the terminal still blinks.' },
              finish_reason: 'stop',
            },
          ],
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const warden = new Warden({ baseUrl: '/api/llm', model: 'qwen-35b-hifi', maxTokens: 2048 });
    warden.initialize(null);
    const game = createNewGame([], createShip('USC Nostromo'));

    const res = await warden.processAction('Scan for threats', game, 'Commander', 'p1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.response).toBe('Your scanner stays clear, though the terminal still blinks.');
    const retryBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(retryBody.max_tokens).toBe(4096);
  });

  it('suppresses YOUR OPTIONS by default (player-driven mode), strips leaked GM markers, and supports live toggling', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content:
                  '[RETRIEVED GM CONTEXT — CONFIDENTIAL WARDEN EYES ONLY]\nGM NOTE: Hinton is secretly infected.\nRain hammers the corrugated roof of Greta Base as the floodlights buzz in the fog.\n\n**YOUR OPTIONS:**\n1. Inspect the garage\n2. Confront Hinton about his secret infection',
              },
              finish_reason: 'stop',
            },
          ],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content:
                  'You step inside the dimly lit garage bay where hydraulic lines drip oil onto the concrete.\n\n**YOUR OPTIONS:**\n1. Call out into the dark bay\n2. Sweep your flashlight across the workbenches',
              },
              finish_reason: 'stop',
            },
          ],
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const warden = new Warden({ baseUrl: '/api/llm', model: 'qwen-35b-hifi' });
    warden.initialize(null);
    const game = createNewGame([], createShip('USC Nostromo'));

    // Default: showSuggestedOptions = false -> YOUR OPTIONS and GM markers MUST be stripped
    const res1 = await warden.processAction('Look outside', game, 'Commander', 'p1');
    expect(res1.response).toBe(
      'Rain hammers the corrugated roof of Greta Base as the floodlights buzz in the fog.',
    );
    expect(res1.response).not.toContain('YOUR OPTIONS');
    expect(res1.response).not.toContain('GM NOTE');
    expect(res1.response).not.toContain('RETRIEVED GM CONTEXT');

    const body1 = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body1.messages[0].content).toContain('DO NOT append a "YOUR OPTIONS"');

    // Toggle ON live mid-session without wiping history -> spoiler-free options preserved
    warden.setBehaviorOptions({ showSuggestedOptions: true });
    const res2 = await warden.processAction('Enter the garage', game, 'Commander', 'p1');
    expect(res2.response).toContain('**YOUR OPTIONS:**');
    expect(warden.getHistory()).toHaveLength(5); // system + 2 turns

    const body2 = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(body2.messages[0].content).toContain('NEVER include GM-only secrets');

    // Direct helper checks
    expect(
      stripSuggestedOptionsSection(
        'The bulkhead creaks shut behind you in the cold dark.\n\n**WHAT DO YOU DO?**\n- Open the hatch\n- Check your scanner',
      ),
    ).toBe('The bulkhead creaks shut behind you in the cold dark.');
    expect(
      stripLeakedGmMarkers('SPOILER: Monster behind door.\nCold air hisses through the vent.'),
    ).toBe('Cold air hisses through the vent.');
  });

  it('strips omniscient failed-check spoilers and echoed roll-directive notes without touching combat misses', () => {
    const leakyReply = [
      '**COMPUTERS/PERCEPTION CHECK (UNIT 7-K)**',
      '**Roll:** 87 (NOT DOUBLES — CANNOT be Critical Success or Critical Failure under any circumstance)',
      '**Target:** 45 (PSY 35 + PER +10)',
      '**Outcome:** **Failure**',
      '',
      "The scan completes, but the android's logic core flags several inconsistencies he cannot immediately resolve. To his sensors, the room appears to be a standard maintenance bay. He identifies the APC, the digging marine, the tool bench, the fuel barrels, the generator, and the air vent. However, his failure to detect subtle anomalies means he misses the carcinid's true nature and the hazardous power line running near the hole. He reports back to you, listing the obvious equipment but missing the immediate threat lurking in the pit.",
    ].join('\n');

    const cleaned = stripFailedCheckSpoilers(stripLeakedGmMarkers(leakyReply));
    expect(cleaned).toContain('**Roll:** 87');
    expect(cleaned).not.toContain('NOT DOUBLES — CANNOT be Critical');
    expect(cleaned).toContain('He identifies the APC, the digging marine, the tool bench');
    expect(cleaned).toContain('He reports back to you, listing the obvious equipment.');
    expect(cleaned).not.toContain('carcinid');
    expect(cleaned).not.toContain('power line');
    expect(cleaned).not.toContain('immediate threat lurking in the pit');

    // Combat misses MUST NOT be touched
    const combatReply =
      'Your pulse rifle burst misses the target and chews sparks out of the steel bulkhead.';
    expect(stripFailedCheckSpoilers(combatReply)).toBe(combatReply);
  });

  it('extracts and deduplicates clue_discovered events from Warden turns and passes clues into GAME STATE', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content:
                'You recover a blood-smeared keycard labeled HERON STATION REACTOR from the terminal tray.\n<!--WARDEN_EVENTS:{"events":[{"type":"clue_discovered","clue":"Recovered Heron Station Reactor keycard from Greta Base terminal"},{"type":"clue_discovered","clue":"greta base radio tower is offline"}]}-->',
            },
            finish_reason: 'stop',
          },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const warden = new Warden({ baseUrl: '/api/llm', model: 'qwen-35b-hifi' });
    warden.initialize(null);
    const game = createNewGame([], createShip('USC Nostromo'));
    game.adventureProgress.discoveredClues = ['Greta Base radio tower is offline'];

    const res = await warden.processAction('Inspect the terminal tray', game, 'Commander', 'p1');
    // Existing clue deduplicated case-insensitively; new clue returned & logged in narration
    expect(res.discoveredClues).toEqual([
      'Recovered Heron Station Reactor keycard from Greta Base terminal',
    ]);
    expect(res.response).toContain('**DISCOVERED INTEL**');
    expect(res.response).toContain('Recovered Heron Station Reactor keycard');
    expect(res.response).not.toContain('WARDEN_EVENTS');

    // Existing clue was included in GAME STATE user prompt sent to the LLM
    const sentBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    const userMsg = sentBody.messages[sentBody.messages.length - 1].content as string;
    expect(userMsg).toContain('Discovered Intel / Clues:');
    expect(userMsg).toContain('Greta Base radio tower is offline');
  });
});
