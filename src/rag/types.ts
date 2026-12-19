// ─── Mission RAG & Warden Codex Types ────────────────────────────────────────

export type RagDocCategory = 'rules' | 'world' | 'warden' | 'module';

export const PLAYER_SAFE_CATEGORIES: readonly RagDocCategory[] = ['rules', 'world'] as const;
export const GM_ONLY_CATEGORIES: readonly RagDocCategory[] = ['warden', 'module'] as const;
export const ALL_RAG_CATEGORIES: readonly RagDocCategory[] = [
  'rules',
  'world',
  'warden',
  'module',
] as const;

export const RAG_CATEGORY_META: Record<
  RagDocCategory,
  { label: string; shortLabel: string; gmOnly: boolean; hint: string }
> = {
  rules: {
    label: 'Rules / Player Guide',
    shortLabel: 'RULES',
    gmOnly: false,
    hint: 'Player-safe core rules & equipment (e.g. Player’s Survival Guide, Shipbreaker’s Toolkit)',
  },
  world: {
    label: 'World / Setting Lore',
    shortLabel: 'WORLD',
    gmOnly: false,
    hint: 'Player-safe sector lore, factions, stations, and custom campaign notes',
  },
  warden: {
    label: 'Warden / Bestiary (GM)',
    shortLabel: 'WARDEN',
    gmOnly: true,
    hint: 'Spoiler-shielded GM guides & monster books (e.g. Warden’s Ops Manual, Unconfirmed Contact Reports)',
  },
  module: {
    label: 'Adventure Module (GM)',
    shortLabel: 'MODULE',
    gmOnly: true,
    hint: 'Spoiler-shielded scenarios & pamphlets (e.g. Another Bug Hunt, Hell’s Gate, Lost Mark)',
  },
};

export interface RagDocumentMeta {
  /** Stable document ID (`doc-${sha256.slice(0, 16)}`) */
  id: string;
  sha256: string;
  title: string;
  fileName: string;
  mimeType: 'application/pdf' | 'text/markdown' | 'text/plain';
  category: RagDocCategory;
  provider: 'local' | 'gdrive';
  driveFileId?: string;
  modifiedTime?: string;
  pageCount: number;
  chunkCount: number;
  sizeBytes: number;
  embeddingModel?: string;
  embeddingDimensions?: number;
  indexedAt: number;
  /** Optional detected standalone scenarios (for anthology modules like Another Bug Hunt) */
  scenarios?: Array<{ id: string; number: string; title: string; description: string }>;
}

export interface RagChunk {
  id: string;
  docId: string;
  index: number;
  text: string;
  page?: number;
  heading?: string;
  scenarioId?: string;
  tokenEstimate: number;
}

export interface RagEmbeddedChunk extends RagChunk {
  /** L2-normalized embedding vector (omitted when indexed in lexical-only fallback mode) */
  embedding?: Float32Array;
}

export interface RagSearchQuery {
  query: string;
  topK?: number;
  /** When false (Player-Safe mode), strictly excludes `warden` and `module` categories */
  gmMode: boolean;
  /** Optional explicit category subset (still intersected with Spoiler Shield when gmMode=false) */
  categories?: RagDocCategory[];
  /** Optional explicit document ID filter */
  docIds?: string[];
  /** Optional active module docId to boost in Warden retrieval */
  boostDocId?: string;
  /** Optional active scenarioId (e.g. 'scenario-1') to boost/prioritize within an anthology module */
  boostScenarioId?: string;
}

export interface RagSearchResult {
  chunk: RagChunk;
  doc: RagDocumentMeta;
  score: number;
  bm25Score: number;
  vectorScore?: number;
  rerankScore?: number;
}

export type RetrievalMode = 'hybrid' | 'hybrid+rerank' | 'lexical';

export interface RagSearchResponse {
  results: RagSearchResult[];
  mode: RetrievalMode;
  tookMs: number;
  warning?: string;
}

export interface RagConfig {
  /** OpenAI-compatible embeddings endpoint base URL (e.g. /api/omlx/v1, http://127.0.0.1:8000/v1, or /api/llm) */
  baseUrl: string;
  /** Embedding model ID served by oMLX / OpenAI-compatible endpoint */
  embeddingModel: string;
  /** Optional API key (not needed for local oMLX or AWS /api/llm proxy) */
  apiKey?: string;
  /** Optional oMLX /v1/rerank model ID */
  rerankModel?: string;
  /** Max chunks injected from the active module per Warden turn */
  moduleTopK: number;
  /** Max chunks injected from the Codex (rules/world/warden) per Warden turn */
  codexTopK: number;
  /** Approximate token budget for ephemeral RAG context per turn */
  maxContextTokens: number;
}

export interface RagStorageEstimate {
  documentCount: number;
  chunkCount: number;
  estimatedBytes: number;
  browserUsageBytes?: number;
  browserQuotaBytes?: number;
  persisted?: boolean;
}

/** Portable JSON format for syncing a single document index to Google Drive (`Mothership GM/indexes/`) */
export interface RagIndexBundle {
  schemaVersion: '1.0.0';
  exportedAt: number;
  doc: RagDocumentMeta;
  chunks: Array<RagChunk & { embedding?: number[] }>;
}

export interface RagIngestProgress {
  stage: 'parsing' | 'chunking' | 'embedding' | 'storing' | 'cached';
  current: number;
  total: number;
  message: string;
}
