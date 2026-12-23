import { extractAdventureFromPdf } from '../adventures/loader';
import { parsePdfAdventure } from '../adventures/pdf-parser';
import { sha256BufferHex } from '../adventures/pdf-utils';
import type { Adventure } from '../types';
import { chunkDocumentText } from './chunker';
import {
  canAttemptEmbeddings,
  OpenAICompatibleEmbeddings,
  type EmbeddingProvider,
} from './embeddings';
import {
  type RagConfig,
  type RagDocCategory,
  type RagDocumentMeta,
  type RagEmbeddedChunk,
  type RagIngestProgress,
} from './types';
import { buildDocIdFromHash, validateRagIndexBundle, type VectorStore } from './vector-store';

export { validateRagIndexBundle };

// ─── Document Ingestion & Index Reconstruction Pipeline ──────────────────────

export interface IngestSourceMeta {
  fileName: string;
  title?: string;
  category: RagDocCategory;
  provider: 'local' | 'gdrive';
  driveFileId?: string;
  modifiedTime?: string;
}

export interface IngestResult {
  doc: RagDocumentMeta;
  adventure?: Adventure;
  fromCache: boolean;
  embedded: boolean;
  embeddingWarning?: string;
}

function deriveTitle(fileName: string, overrideTitle?: string): string {
  if (overrideTitle?.trim()) return overrideTitle.trim();
  return (
    fileName
      .replace(/\.(pdf|md|markdown|txt)$/i, '')
      .replace(/[-_]+/g, ' ')
      .replace(/\bv\d+(\.\d+)?\b/gi, '')
      .trim() || 'Untitled Codex Document'
  );
}

/**
 * Guess a helpful default Codex category based on well-known Mothership titles.
 */
export function inferDefaultCategory(fileName: string): RagDocCategory {
  const lower = fileName.toLowerCase();
  if (
    lower.includes('player') ||
    lower.includes('survival') ||
    lower.includes('shipbreaker') ||
    lower.includes('psg') ||
    lower.includes('rules')
  ) {
    return 'rules';
  }
  if (
    lower.includes('warden') ||
    lower.includes('unconfirmed') ||
    lower.includes('contact report') ||
    lower.includes('bestiary') ||
    lower.includes('wom') ||
    lower.includes('ucr')
  ) {
    return 'warden';
  }
  if (lower.endsWith('.md') || lower.endsWith('.txt') || lower.includes('lore') || lower.includes('world')) {
    return 'world';
  }
  return 'module';
}

async function embedChunksBestEffort(
  chunks: RagEmbeddedChunk[],
  config: RagConfig,
  onProgress?: (progress: RagIngestProgress) => void,
  createProvider: (cfg: RagConfig) => EmbeddingProvider = (cfg) =>
    new OpenAICompatibleEmbeddings(cfg),
): Promise<{
  embeddedChunks: RagEmbeddedChunk[];
  embeddingModel?: string;
  embeddingDimensions?: number;
  embedded: boolean;
  warning?: string;
}> {
  if (!canAttemptEmbeddings(config) || chunks.length === 0) {
    return {
      embeddedChunks: chunks,
      embedded: false,
      warning: !canAttemptEmbeddings(config)
        ? 'No embedding model configured; indexed for BM25 lexical search only. Configure oMLX in Config to enable vector embeddings.'
        : undefined,
    };
  }

  try {
    const provider = createProvider(config);
    onProgress?.({
      stage: 'embedding',
      current: 0,
      total: chunks.length,
      message: `Embedding ${chunks.length} chunks via ${config.embeddingModel || config.baseUrl}...`,
    });

    const { vectors, model, dimensions } = await provider.embedTexts(
      chunks.map((c) => (c.heading ? `${c.heading}\n${c.text}` : c.text)),
      (completed, total) => {
        onProgress?.({
          stage: 'embedding',
          current: completed,
          total,
          message: `Embedding chunks (${completed}/${total})...`,
        });
      },
    );

    const embeddedChunks = chunks.map((chunk, i) => ({
      ...chunk,
      embedding: vectors[i],
    }));

    return {
      embeddedChunks,
      embeddingModel: model || config.embeddingModel.trim() || 'server-default',
      embeddingDimensions: dimensions,
      embedded: true,
    };
  } catch (err) {
    return {
      embeddedChunks: chunks,
      embedded: false,
      warning: `Embeddings failed (${err instanceof Error ? err.message : 'endpoint unreachable'}); saved with BM25 lexical search only.`,
    };
  }
}

/**
 * Ingest a PDF ArrayBuffer (local upload or Google Drive download) into the VectorStore.
 * Uses sha256 deduplication so re-loading an already-indexed PDF hits cache immediately.
 */
export async function ingestPdfDocument(
  store: VectorStore,
  config: RagConfig,
  buffer: ArrayBuffer,
  meta: IngestSourceMeta,
  onProgress?: (progress: RagIngestProgress) => void,
  createProvider?: (cfg: RagConfig) => EmbeddingProvider,
): Promise<IngestResult> {
  const sha256 = await sha256BufferHex(buffer);
  const existing = await store.getDocumentByHash(sha256);
  const targetModel = config.embeddingModel.trim();
  const hasMatchingEmbeddings =
    Boolean(existing?.embeddingDimensions) &&
    (!targetModel || existing?.embeddingModel === targetModel);

  if (existing && (hasMatchingEmbeddings || !canAttemptEmbeddings(config))) {
    onProgress?.({
      stage: 'cached',
      current: existing.chunkCount,
      total: existing.chunkCount,
      message: `Cache hit: "${existing.title}" already indexed (${existing.chunkCount} chunks).`,
    });

    // Update category if user explicitly categorized it differently
    const doc =
      existing.category !== meta.category
        ? (await store.updateDocumentCategory(existing.id, meta.category)) || existing
        : existing;

    const adventure = await reconstructAdventureFromIndexedDoc(store, doc.id);
    return {
      doc,
      adventure: adventure || undefined,
      fromCache: true,
      embedded: Boolean(doc.embeddingDimensions),
    };
  }

  onProgress?.({
    stage: 'parsing',
    current: 0,
    total: 1,
    message: `Extracting PDF pages from ${meta.fileName}...`,
  });

  const { adventure, pageCount } = await parsePdfAdventure(
    buffer,
    {
      provider: meta.provider,
      fileName: meta.fileName,
      fileId: meta.driveFileId,
      modifiedTime: meta.modifiedTime,
    },
    (prog) => {
      onProgress?.({
        stage: 'parsing',
        current: prog.current,
        total: prog.total,
        message: `Extracting PDF page ${prog.current}/${prog.total}...`,
      });
    },
  );

  const docId = buildDocIdFromHash(sha256);
  onProgress?.({
    stage: 'chunking',
    current: 0,
    total: 1,
    message: 'Chunking document sections and stat blocks...',
  });

  const chunks: RagEmbeddedChunk[] = chunkDocumentText(docId, adventure.sourceText || '');
  const embedOut = await embedChunksBestEffort(chunks, config, onProgress, createProvider);

  const docMeta: RagDocumentMeta = {
    id: docId,
    sha256,
    title: deriveTitle(meta.fileName, meta.title || adventure.title),
    fileName: meta.fileName,
    mimeType: 'application/pdf',
    category: meta.category,
    provider: meta.provider,
    driveFileId: meta.driveFileId,
    modifiedTime: meta.modifiedTime,
    pageCount,
    chunkCount: embedOut.embeddedChunks.length,
    sizeBytes: buffer.byteLength,
    embeddingModel: embedOut.embeddingModel,
    embeddingDimensions: embedOut.embeddingDimensions,
    indexedAt: Date.now(),
    scenarios: adventure.standaloneScenarios,
  };

  onProgress?.({
    stage: 'storing',
    current: 1,
    total: 1,
    message: `Persisting ${docMeta.chunkCount} chunks to local Vector Store...`,
  });

  await store.putDocument(docMeta, embedOut.embeddedChunks);

  return {
    doc: docMeta,
    adventure,
    fromCache: false,
    embedded: embedOut.embedded,
    embeddingWarning: embedOut.warning,
  };
}

/**
 * Ingest a Markdown or plain-text world/lore document into the VectorStore.
 */
export async function ingestTextDocument(
  store: VectorStore,
  config: RagConfig,
  rawText: string,
  meta: IngestSourceMeta,
  onProgress?: (progress: RagIngestProgress) => void,
  createProvider?: (cfg: RagConfig) => EmbeddingProvider,
): Promise<IngestResult> {
  const bytes = new TextEncoder().encode(rawText);
  const sha256 = await sha256BufferHex(bytes.buffer);
  const existing = await store.getDocumentByHash(sha256);
  const targetModel = config.embeddingModel.trim();
  const hasMatchingEmbeddings =
    Boolean(existing?.embeddingDimensions) &&
    (!targetModel || existing?.embeddingModel === targetModel);

  if (existing && (hasMatchingEmbeddings || !canAttemptEmbeddings(config))) {
    onProgress?.({
      stage: 'cached',
      current: existing.chunkCount,
      total: existing.chunkCount,
      message: `Cache hit: "${existing.title}" already indexed.`,
    });
    return {
      doc: existing,
      fromCache: true,
      embedded: Boolean(existing.embeddingDimensions),
    };
  }

  const docId = buildDocIdFromHash(sha256);
  onProgress?.({
    stage: 'chunking',
    current: 0,
    total: 1,
    message: `Chunking ${meta.fileName}...`,
  });

  const chunks: RagEmbeddedChunk[] = chunkDocumentText(docId, rawText);
  const embedOut = await embedChunksBestEffort(chunks, config, onProgress, createProvider);

  const mimeType: RagDocumentMeta['mimeType'] = meta.fileName.toLowerCase().endsWith('.md')
    ? 'text/markdown'
    : 'text/plain';

  const docMeta: RagDocumentMeta = {
    id: docId,
    sha256,
    title: deriveTitle(meta.fileName, meta.title),
    fileName: meta.fileName,
    mimeType,
    category: meta.category,
    provider: meta.provider,
    driveFileId: meta.driveFileId,
    modifiedTime: meta.modifiedTime,
    pageCount: 1,
    chunkCount: embedOut.embeddedChunks.length,
    sizeBytes: bytes.byteLength,
    embeddingModel: embedOut.embeddingModel,
    embeddingDimensions: embedOut.embeddingDimensions,
    indexedAt: Date.now(),
  };

  onProgress?.({
    stage: 'storing',
    current: 1,
    total: 1,
    message: `Persisting ${docMeta.chunkCount} chunks to local Vector Store...`,
  });

  await store.putDocument(docMeta, embedOut.embeddedChunks);

  return {
    doc: docMeta,
    fromCache: false,
    embedded: embedOut.embedded,
    embeddingWarning: embedOut.warning,
  };
}

/**
 * Re-embed an already stored document using the currently configured oMLX/API embedding model
 * (no need to re-upload the original PDF!).
 */
export async function reembedDocument(
  store: VectorStore,
  config: RagConfig,
  docId: string,
  onProgress?: (progress: RagIngestProgress) => void,
  createProvider?: (cfg: RagConfig) => EmbeddingProvider,
): Promise<IngestResult | null> {
  const existing = await store.getDocument(docId);
  if (!existing) return null;

  const existingChunks = await store.getChunksByDocIds([docId]);
  existingChunks.sort((a, b) => a.index - b.index);

  // Re-chunk from stored page text so improved scenario-boundary & heading detection
  // takes effect immediately when clicking RE-EMBED in Codex Library.
  let lastPage: number | undefined;
  const parts: string[] = [];
  for (const chunk of existingChunks) {
    if (chunk.page !== undefined && chunk.page !== lastPage) {
      parts.push(`\n--- [PAGE ${chunk.page}] ---\n`);
      lastPage = chunk.page;
    }
    parts.push(chunk.text);
  }
  const reconstructedText = parts.join('\n\n');
  const chunks: RagEmbeddedChunk[] =
    reconstructedText.trim().length > 0
      ? chunkDocumentText(docId, reconstructedText)
      : existingChunks;

  const embedOut = await embedChunksBestEffort(chunks, config, onProgress, createProvider);
  const updatedDoc: RagDocumentMeta = {
    ...existing,
    chunkCount: embedOut.embeddedChunks.length,
    embeddingModel: embedOut.embeddingModel,
    embeddingDimensions: embedOut.embeddingDimensions,
    indexedAt: Date.now(),
  };

  await store.putDocument(updatedDoc, embedOut.embeddedChunks);

  return {
    doc: updatedDoc,
    fromCache: false,
    embedded: embedOut.embedded,
    embeddingWarning: embedOut.warning,
  };
}

/**
 * Reconstruct a playable Adventure object directly from an indexed Codex document
 * so users can start new missions from persisted library modules without re-uploading PDFs.
 */
export async function reconstructAdventureFromIndexedDoc(
  store: VectorStore,
  docId: string,
): Promise<Adventure | null> {
  const doc = await store.getDocument(docId);
  if (!doc) return null;

  const chunks = await store.getChunksByDocIds([docId]);
  chunks.sort((a, b) => a.index - b.index);

  // Reconstruct lightweight text with page markers (used only for scenario detection & fallback)
  let lastPage: number | undefined;
  const parts: string[] = [];
  for (const chunk of chunks) {
    if (chunk.page !== undefined && chunk.page !== lastPage) {
      parts.push(`\n--- [PAGE ${chunk.page}] ---\n`);
      lastPage = chunk.page;
    }
    parts.push(chunk.text);
  }
  const reconstructedText = parts.join('\n\n');

  const adventure = extractAdventureFromPdf(reconstructedText, doc.fileName, doc.pageCount);
  adventure.title = doc.title;
  adventure.source = {
    provider: doc.provider,
    fileId: doc.driveFileId,
    fileName: doc.fileName,
    modifiedTime: doc.modifiedTime,
    sha256: doc.sha256,
    pageCount: doc.pageCount,
  };
  if (doc.scenarios && doc.scenarios.length > 0 && !adventure.standaloneScenarios) {
    adventure.standaloneScenarios = doc.scenarios;
  }

  return adventure;
}
