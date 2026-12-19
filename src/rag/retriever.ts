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
  moduleResults: RagSearchResult[];
  codexResults: RagSearchResult[];
  allResults: RagSearchResult[];
  mode: RetrievalMode;
  tookMs: number;
  totalTokens: number;
  warning?: string;
}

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
   * pulls relevant excerpts from BOTH the active module (scenario-boosted)
   * and the persistent Codex Library (rules, world lore, bestiary).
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

    const queryParts = [
      input.action.trim(),
      activeAct?.title || '',
      activeScene?.location || '',
      input.recentNarration ? input.recentNarration.slice(-320) : '',
    ].filter(Boolean);
    const combinedQuery = queryParts.join(' ');

    const selectedScenarioId =
      input.gameState.adventure?.selectedScenarioId &&
      input.gameState.adventure.selectedScenarioId !== 'all'
        ? input.gameState.adventure.selectedScenarioId
        : undefined;

    // Pass 1: Active module chunks (GM-authorized, scenario-scoped boost)
    let moduleResults: RagSearchResult[] = [];
    let mode: RetrievalMode = 'lexical';
    let warning: string | undefined;

    if (input.activeModuleDocId && config.moduleTopK > 0) {
      const modRes = await this.search({
        query: combinedQuery,
        topK: config.moduleTopK,
        gmMode: true,
        docIds: [input.activeModuleDocId],
        boostDocId: input.activeModuleDocId,
        boostScenarioId: selectedScenarioId,
      });
      moduleResults = modRes.results;
      mode = modRes.mode;
      warning = modRes.warning;
    }

    // Pass 2: Codex Library chunks (rules, world lore, warden/bestiary guides)
    let codexResults: RagSearchResult[] = [];
    if (config.codexTopK > 0) {
      const codexRes = await this.search({
        query: combinedQuery,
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

    // Deduplicate and enforce strict token budget
    const seen = new Set<string>();
    const budgetedModule: RagSearchResult[] = [];
    const budgetedCodex: RagSearchResult[] = [];
    let totalTokens = 0;
    const budget = Math.max(400, config.maxContextTokens || 3200);

    // Reserve primary budget for active module first, then fill with world/rules/bestiary
    for (const item of moduleResults) {
      if (seen.has(item.chunk.id)) continue;
      if (totalTokens + item.chunk.tokenEstimate > budget && budgetedModule.length > 0) break;
      seen.add(item.chunk.id);
      budgetedModule.push(item);
      totalTokens += item.chunk.tokenEstimate;
    }

    for (const item of codexResults) {
      if (seen.has(item.chunk.id)) continue;
      if (totalTokens + item.chunk.tokenEstimate > budget && budgetedModule.length + budgetedCodex.length > 0) {
        break;
      }
      seen.add(item.chunk.id);
      budgetedCodex.push(item);
      totalTokens += item.chunk.tokenEstimate;
    }

    return {
      moduleResults: budgetedModule,
      codexResults: budgetedCodex,
      allResults: [...budgetedModule, ...budgetedCodex],
      mode,
      tookMs: elapsedMs(startMs),
      totalTokens,
      warning,
    };
  }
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
      mult *= 1.35;
    } else {
      mult *= 0.55;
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
