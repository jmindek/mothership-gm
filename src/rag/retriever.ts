import type { GameState } from '../types';
import { scoreChunksBm25 } from './bm25';
import {
  canAttemptEmbeddings,
  OpenAICompatibleEmbeddings,
  type EmbeddingProvider,
} from './embeddings';
import {
  ALL_RAG_CATEGORIES,
  PLAYER_SAFE_CATEGORIES,
  type RagConfig,
  type RagDocCategory,
  type RagDocumentMeta,
  type RagEmbeddedChunk,
  type RagSearchQuery,
  type RagSearchResponse,
  type RagSearchResult,
  type RetrievalMode,
} from './types';
import { cosineDotNormalized, type VectorStore } from './vector-store';

// ─── Hybrid BM25 + Vector RRF Retriever ──────────────────────────────────────
// Fuses exact lexical BM25 scores with dense L2-normalized cosine similarity
// via Reciprocal Rank Fusion (RRF), enforces Spoiler Shield at the query layer,
// and gracefully falls back to lexical-only if oMLX/embeddings are offline.

const RRF_K = 60;

export interface WardenTurnRetrievalInput {
  action: string;
  gameState: GameState;
  recentNarration?: string;
  activeModuleDocId?: string;
}

export interface WardenTurnRetrievalResult {
  /** Pinned module overview, active scenario setup, and recurring global hazards (always active) */
  pinnedModuleResults: RagSearchResult[];
  /** Action-focused module chunks + adjacent continuation chunks for the current turn */
  moduleResults: RagSearchResult[];
  codexResults: RagSearchResult[];
  allResults: RagSearchResult[];
  mode: RetrievalMode;
  tookMs: number;
  totalTokens: number;
  warning?: string;
}

const GLOBAL_MECHANICS_PROBE =
  'overview warden threat hazard trigger signal radio comms transmission infection contagion countdown timer clock panic';

const NON_SUBSTANTIVE_INTRO_RE =
  /^\s*(table of contents|contents|credits|copyright|isbn|printed in|all rights reserved|acknowledg)/i;

export class RagRetriever {
  constructor(
    private readonly store: VectorStore,
    private readonly getConfig: () => RagConfig,
    private readonly createProvider: (cfg: RagConfig) => EmbeddingProvider = (cfg) =>
      new OpenAICompatibleEmbeddings(cfg),
  ) {}

  /**
   * Run a Hybrid (Vector + BM25 RRF) or Lexical search across persisted documents.
   * Enforces Spoiler Shield: when `gmMode === false`, `warden` and `module` docs
   * are strictly excluded before scoring.
   */
  async search(query: RagSearchQuery): Promise<RagSearchResponse> {
    const startMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const trimmedQuery = query.query.trim();
    const topK = Math.max(1, query.topK ?? 8);

    if (!trimmedQuery) {
      return { results: [], mode: 'lexical', tookMs: 0 };
    }

    const allowedByShield = new Set<RagDocCategory>(
      query.gmMode ? ALL_RAG_CATEGORIES : PLAYER_SAFE_CATEGORIES,
    );
    const requestedCategories =
      query.categories && query.categories.length > 0
        ? new Set(query.categories.filter((c) => allowedByShield.has(c)))
        : allowedByShield;

    const allDocs = await this.store.listDocuments();
    const docIdFilter = query.docIds ? new Set(query.docIds) : null;
    const eligibleDocs = allDocs.filter((doc) => {
      if (!requestedCategories.has(doc.category)) return false;
      if (docIdFilter && !docIdFilter.has(doc.id)) return false;
      return true;
    });

    if (eligibleDocs.length === 0) {
      return { results: [], mode: 'lexical', tookMs: elapsedMs(startMs) };
    }

    const docMap = new Map<string, RagDocumentMeta>(eligibleDocs.map((d) => [d.id, d]));
    const chunks = await this.store.getChunksByDocIds(eligibleDocs.map((d) => d.id));
    if (chunks.length === 0) {
      return { results: [], mode: 'lexical', tookMs: elapsedMs(startMs) };
    }

    // 1. BM25 lexical scoring (always available, zero network cost)
    const bm25Scores = scoreChunksBm25(trimmedQuery, chunks);
    const bm25Ranked = Array.from(bm25Scores.entries()).sort((a, b) => b[1] - a[1]);
    const bm25RankMap = new Map<string, number>();
    bm25Ranked.forEach(([chunkId], idx) => bm25RankMap.set(chunkId, idx + 1));

    // 2. Optional dense vector scoring (oMLX / OpenAI-compatible embeddings)
    const config = this.getConfig();
    const vectorScores = new Map<string, number>();
    let mode: RetrievalMode = 'lexical';
    let warning: string | undefined;

    const hasAnyVectors = chunks.some((c) => c.embedding && c.embedding.length > 0);
    if (hasAnyVectors && canAttemptEmbeddings(config)) {
      try {
        const provider = this.createProvider(config);
        const { vector: queryVec, dimensions: queryDim } = await provider.embedQuery(trimmedQuery);

        let matchedVectorCount = 0;
        let mismatchedVectorCount = 0;
        for (const chunk of chunks) {
          if (!chunk.embedding || chunk.embedding.length === 0) continue;
          if (chunk.embedding.length !== queryDim) {
            mismatchedVectorCount++;
            continue;
          }
          const sim = cosineDotNormalized(queryVec, chunk.embedding);
          vectorScores.set(chunk.id, sim);
          matchedVectorCount++;
        }

        if (matchedVectorCount > 0) {
          mode = 'hybrid';
        }
        if (mismatchedVectorCount > 0) {
          warning =
            'Some documents were indexed with a different embedding dimension; re-embed them in Codex Library for full hybrid accuracy.';
        }
      } catch (err) {
        warning = `Embedding endpoint unavailable (${err instanceof Error ? err.message : 'offline'}); using BM25 lexical search.`;
      }
    } else if (!hasAnyVectors) {
      warning = undefined;
    }

    const vectorRanked = Array.from(vectorScores.entries()).sort((a, b) => b[1] - a[1]);
    const vectorRankMap = new Map<string, number>();
    vectorRanked.forEach(([chunkId], idx) => vectorRankMap.set(chunkId, idx + 1));

    // 3. Fuse BM25 + Vector ranks with Reciprocal Rank Fusion (RRF) + domain boosts
    const scored: RagSearchResult[] = [];
    for (const chunk of chunks) {
      const bm25Score = bm25Scores.get(chunk.id) || 0;
      const vectorScore = vectorScores.get(chunk.id);
      const bm25Rank = bm25RankMap.get(chunk.id);
      const vectorRank = vectorRankMap.get(chunk.id);

      // Skip chunks with neither lexical hit nor vector score
      if (bm25Rank === undefined && vectorRank === undefined) continue;
      // In vector-only match without lexical overlap, drop clearly irrelevant negative/near-zero matches
      if (bm25Rank === undefined && (vectorScore ?? 0) <= 0.05) continue;

      let rrf = 0;
      if (bm25Rank !== undefined) rrf += 1 / (RRF_K + bm25Rank);
      if (vectorRank !== undefined) rrf += 1 / (RRF_K + vectorRank);

      const doc = docMap.get(chunk.docId)!;
      const multiplier = computeBoostMultiplier(chunk, doc, query);

      scored.push({
        chunk: stripEmbedding(chunk),
        doc,
        score: rrf * multiplier,
        bm25Score,
        vectorScore,
      });
    }

    scored.sort((a, b) => b.score - a.score);

    // 4. Optional oMLX /v1/rerank second-stage reranking
    let finalResults = scored.slice(0, topK);
    if (config.rerankModel?.trim() && scored.length > 1) {
      const candidatePool = scored.slice(0, Math.min(scored.length, Math.max(topK * 3, 15)));
      try {
        const provider = this.createProvider(config);
        if (provider.rerank) {
          const reranked = await provider.rerank(
            trimmedQuery,
            candidatePool.map((item) => item.chunk.text),
            topK,
          );
          if (reranked.length > 0) {
            finalResults = reranked
              .filter((r) => r.index >= 0 && r.index < candidatePool.length)
              .map((r) => ({
                ...candidatePool[r.index],
                rerankScore: r.score,
                score: r.score,
              }));
            mode = mode === 'hybrid' ? 'hybrid+rerank' : 'lexical';
          }
        }
      } catch {
        // Keep RRF order if reranker is unavailable
      }
    }

    return {
      results: finalResults,
      mode,
      tookMs: elapsedMs(startMs),
      warning,
    };
  }

  /**
   * Build budgeted, spoiler-aware retrieval context for an AI Warden turn:
   * 1. Pins the active module's scenario overview & recurring global hazards (e.g. radio/signal/infection rules)
   *    so persistent mechanics are never forgotten between turns.
   * 2. Runs a focused Action-Only hybrid search (unpolluted by previous-room narration) + adjacent chunk
   *    expansion (`index ± 1`) so multi-paragraph room encounters are never split in half.
   * 3. Pulls supplementary Codex Library chunks (rules, world lore, bestiary).
   */
  async retrieveForWardenTurn(input: WardenTurnRetrievalInput): Promise<WardenTurnRetrievalResult> {
    const startMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const config = this.getConfig();

    const activeAct = input.gameState.adventure?.acts.find(
      (a) => a.id === input.gameState.adventureProgress.currentActId,
    );
    const activeScene = activeAct?.scenes.find(
      (s) => s.id === input.gameState.adventureProgress.currentSceneId,
    );

    const cleanAction = input.action.trim();
    const contextQuery = [
      cleanAction,
      activeAct?.title || '',
      activeScene?.location || '',
      input.recentNarration ? input.recentNarration.slice(-200) : '',
    ]
      .filter(Boolean)
      .join(' ');

    const selectedScenarioId =
      input.gameState.adventure?.selectedScenarioId &&
      input.gameState.adventure.selectedScenarioId !== 'all'
        ? input.gameState.adventure.selectedScenarioId
        : undefined;

    // Resolve active module docId (fallback to matching indexed module by title for older saves)
    let resolvedModuleDocId = input.activeModuleDocId;
    const allDocs = await this.store.listDocuments();
    let activeModuleDoc = resolvedModuleDocId
      ? allDocs.find((d) => d.id === resolvedModuleDocId)
      : undefined;

    if (!activeModuleDoc && input.gameState.adventure?.title) {
      const targetTitle = input.gameState.adventure.title.trim().toLowerCase();
      activeModuleDoc = allDocs.find(
        (d) =>
          d.category === 'module' &&
          (d.title.trim().toLowerCase() === targetTitle ||
            d.title.trim().toLowerCase().includes(targetTitle) ||
            targetTitle.includes(d.title.trim().toLowerCase())),
      );
      resolvedModuleDocId = activeModuleDoc?.id;
    }

    // Pass 1: Active module chunks (Action-focused primary + adjacent chunk expansion + pinned global mechanics)
    let pinnedCandidates: RagSearchResult[] = [];
    let moduleCandidates: RagSearchResult[] = [];
    let mode: RetrievalMode = 'lexical';
    let warning: string | undefined;

    if (resolvedModuleDocId && activeModuleDoc && config.moduleTopK > 0) {
      const allModuleChunks = (await this.store.getChunksByDocIds([resolvedModuleDocId])).sort(
        (a, b) => a.index - b.index,
      );
      const chunkByIndex = new Map<number, RagEmbeddedChunk>(
        allModuleChunks.map((c) => [c.index, c]),
      );

      // 1A. Pinned scenario overview & recurring global hazards (for real multi-chunk modules)
      if (allModuleChunks.length >= 4) {
        pinnedCandidates = selectPinnedModuleChunks(
          allModuleChunks,
          activeModuleDoc,
          selectedScenarioId,
          activeAct?.title,
        );
      }

      // 1B. Primary action-focused search (zero previous-room narration pollution!)
      const primaryQuery = cleanAction.length >= 4 ? cleanAction : contextQuery;
      const modRes = await this.search({
        query: primaryQuery,
        topK: config.moduleTopK,
        gmMode: true,
        docIds: [resolvedModuleDocId],
        boostDocId: resolvedModuleDocId,
        boostScenarioId: selectedScenarioId,
      });
      mode = modRes.mode;
      warning = modRes.warning;

      // Expand immediate neighbor chunks (index + 1, and index - 1 on same page) for top 2 hits
      // so room headings and their encounter details are never severed across a chunk split.
      const expanded: RagSearchResult[] = [];
      const expandedIds = new Set<string>();
      const pushUnique = (item: RagSearchResult) => {
        if (expandedIds.has(item.chunk.id)) return;
        expandedIds.add(item.chunk.id);
        expanded.push(item);
      };

      modRes.results.forEach((hit, rank) => {
        pushUnique(hit);
        if (rank < 2) {
          const next = chunkByIndex.get(hit.chunk.index + 1);
          if (
            next &&
            (hit.chunk.page === undefined ||
              next.page === undefined ||
              next.page === hit.chunk.page ||
              next.page === hit.chunk.page + 1)
          ) {
            pushUnique({
              chunk: stripEmbedding(next),
              doc: activeModuleDoc!,
              score: hit.score * 0.92,
              bm25Score: 0,
            });
          }
          const prev = chunkByIndex.get(hit.chunk.index - 1);
          if (prev && hit.chunk.page !== undefined && prev.page === hit.chunk.page) {
            pushUnique({
              chunk: stripEmbedding(prev),
              doc: activeModuleDoc!,
              score: hit.score * 0.88,
              bm25Score: 0,
            });
          }
        }
      });

      // 1C. Lightweight local BM25 context assist (handles vague actions like "I open it" or "continue")
      if (contextQuery && contextQuery !== primaryQuery) {
        const ctxScores = scoreChunksBm25(contextQuery, allModuleChunks);
        const ctxTop = Array.from(ctxScores.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 2);
        for (const [cid, bScore] of ctxTop) {
          if (expandedIds.has(cid)) continue;
          const rawChunk = allModuleChunks.find((c) => c.id === cid);
          if (!rawChunk) continue;
          pushUnique({
            chunk: stripEmbedding(rawChunk),
            doc: activeModuleDoc,
            score: bScore * 0.01,
            bm25Score: bScore,
          });
        }
      }

      moduleCandidates = expanded;
    }

    // Pass 2: Codex Library chunks (rules, world lore, warden/bestiary guides)
    let codexResults: RagSearchResult[] = [];
    if (config.codexTopK > 0) {
      const codexQuery = cleanAction.length >= 20 ? cleanAction : contextQuery;
      const codexRes = await this.search({
        query: codexQuery,
        topK: config.codexTopK,
        gmMode: true,
        categories: ['rules', 'world', 'warden'],
      });
      codexResults = codexRes.results;
      if (codexRes.mode === 'hybrid+rerank' || (codexRes.mode === 'hybrid' && mode === 'lexical')) {
        mode = codexRes.mode;
      }
      warning = warning || codexRes.warning;
    }

    // Deduplicate and enforce strict token budget with reserved slices so neither
    // the player's exact location/action hits nor the global scenario mechanics get evicted.
    const seen = new Set<string>();
    const budgetedPinned: RagSearchResult[] = [];
    const budgetedModule: RagSearchResult[] = [];
    const budgetedCodex: RagSearchResult[] = [];
    let totalTokens = 0;
    const budget = Math.max(400, config.maxContextTokens || 5200);
    const pinnedTokenCap = Math.min(1300, Math.floor(budget * 0.3));
    const modulePrimaryCap = Math.max(budget - pinnedTokenCap - 700, Math.floor(budget * 0.55));

    // 1. Primary action-focused module hits + adjacent room continuations
    for (const item of moduleCandidates) {
      if (seen.has(item.chunk.id)) continue;
      if (totalTokens + item.chunk.tokenEstimate > modulePrimaryCap && budgetedModule.length >= 2) {
        break;
      }
      seen.add(item.chunk.id);
      budgetedModule.push(item);
      totalTokens += item.chunk.tokenEstimate;
    }

    // 2. Pinned scenario overview & global recurring hazards (deduplicated against Pass 1)
    let pinnedTokens = 0;
    for (const item of pinnedCandidates) {
      if (seen.has(item.chunk.id)) continue;
      if (
        (pinnedTokens + item.chunk.tokenEstimate > pinnedTokenCap && budgetedPinned.length > 0) ||
        totalTokens + item.chunk.tokenEstimate > budget
      ) {
        break;
      }
      seen.add(item.chunk.id);
      budgetedPinned.push(item);
      pinnedTokens += item.chunk.tokenEstimate;
      totalTokens += item.chunk.tokenEstimate;
    }

    // 3. Remaining module hits if budget allows
    for (const item of moduleCandidates) {
      if (seen.has(item.chunk.id)) continue;
      if (totalTokens + item.chunk.tokenEstimate > budget - 400 && budgetedModule.length > 0) break;
      seen.add(item.chunk.id);
      budgetedModule.push(item);
      totalTokens += item.chunk.tokenEstimate;
    }

    // 4. Codex Library (rules, world, bestiary)
    for (const item of codexResults) {
      if (seen.has(item.chunk.id)) continue;
      if (
        totalTokens + item.chunk.tokenEstimate > budget &&
        budgetedPinned.length + budgetedModule.length + budgetedCodex.length > 0
      ) {
        break;
      }
      seen.add(item.chunk.id);
      budgetedCodex.push(item);
      totalTokens += item.chunk.tokenEstimate;
    }

    return {
      pinnedModuleResults: budgetedPinned,
      moduleResults: budgetedModule,
      codexResults: budgetedCodex,
      allResults: [...budgetedPinned, ...budgetedModule, ...budgetedCodex],
      mode,
      tookMs: elapsedMs(startMs),
      totalTokens,
      warning,
    };
  }
}

function isSubstantiveIntroChunk(chunk: RagEmbeddedChunk): boolean {
  const text = chunk.text.trim();
  if (text.length < 120) return false;
  if (NON_SUBSTANTIVE_INTRO_RE.test(text)) return false;
  return true;
}

/**
 * Select up to 4 pinned chunks from the active module:
 * - Up to 2 opening substantive chunks for the active scenario (or module start)
 * - Up to 2 high-signal global mechanics / recurring hazard chunks (e.g. radio/signal triggers, infection, clocks)
 */
function selectPinnedModuleChunks(
  sortedChunks: RagEmbeddedChunk[],
  doc: RagDocumentMeta,
  selectedScenarioId?: string,
  activeActTitle?: string,
): RagSearchResult[] {
  const selected: RagSearchResult[] = [];
  const pickedIds = new Set<string>();

  const addChunk = (chunk: RagEmbeddedChunk, score: number) => {
    if (pickedIds.has(chunk.id)) return;
    pickedIds.add(chunk.id);
    selected.push({
      chunk: stripEmbedding(chunk),
      doc,
      score,
      bm25Score: score,
    });
  };

  // 1. Active scenario start (or module start)
  let startIdx = 0;
  if (selectedScenarioId) {
    const scenNum = selectedScenarioId.replace(/^scenario-/i, '');
    const explicitTitleIdx = sortedChunks.findIndex((c) => {
      if (c.scenarioId === selectedScenarioId && isSubstantiveIntroChunk(c)) return true;
      if (activeActTitle && c.text.toLowerCase().includes(activeActTitle.toLowerCase())) return true;
      return new RegExp(`\\bScenario\\s+${scenNum}\\s*[:–-]`, 'i').test(c.text);
    });
    if (explicitTitleIdx >= 0) {
      startIdx = explicitTitleIdx;
    }
  }

  let introCount = 0;
  for (let i = startIdx; i < sortedChunks.length && introCount < 2; i++) {
    if (isSubstantiveIntroChunk(sortedChunks[i])) {
      addChunk(sortedChunks[i], 1.0 - introCount * 0.05);
      introCount++;
    }
  }

  // 2. Global mechanics / recurring hazard chunks (zero-latency local BM25)
  const hazardPool = sortedChunks.filter((c) => {
    if (!isSubstantiveIntroChunk(c)) return false;
    if (!selectedScenarioId) return true;
    // Prefer active scenario or front-matter pages (<= 14) so we don't pin Scenario 4 climax rules during Scenario 1
    return (
      !c.scenarioId ||
      c.scenarioId === selectedScenarioId ||
      (c.page !== undefined && c.page <= 14)
    );
  });

  const hazardScores = scoreChunksBm25(
    activeActTitle ? `${GLOBAL_MECHANICS_PROBE} ${activeActTitle}` : GLOBAL_MECHANICS_PROBE,
    hazardPool,
  );
  const topHazardIds = Array.from(hazardScores.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4);

  let hazardCount = 0;
  for (const [cid, score] of topHazardIds) {
    if (hazardCount >= 2) break;
    if (pickedIds.has(cid)) continue;
    const chunk = hazardPool.find((c) => c.id === cid);
    if (!chunk) continue;
    addChunk(chunk, score);
    hazardCount++;
  }

  return selected;
}

function computeBoostMultiplier(
  chunk: RagEmbeddedChunk,
  doc: RagDocumentMeta,
  query: RagSearchQuery,
): number {
  let mult = 1;
  if (query.boostDocId && chunk.docId === query.boostDocId) {
    mult *= 1.15;
  }
  if (
    query.boostScenarioId &&
    doc.scenarios &&
    doc.scenarios.length > 1 &&
    chunk.scenarioId
  ) {
    if (chunk.scenarioId === query.boostScenarioId) {
      mult *= 1.2;
    } else {
      mult *= 0.88;
    }
  }
  return mult;
}

function stripEmbedding(chunk: RagEmbeddedChunk): RagSearchResult['chunk'] {
  const { embedding: _ignored, ...rest } = chunk;
  return rest;
}

function elapsedMs(startMs: number): number {
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return Math.max(0, Math.round(now - startMs));
}
