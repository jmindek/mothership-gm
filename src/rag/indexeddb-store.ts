import type {
  RagDocCategory,
  RagDocumentMeta,
  RagEmbeddedChunk,
  RagIndexBundle,
  RagStorageEstimate,
} from './types';
import { l2Normalize, MemoryVectorStore, type VectorStore } from './vector-store';

// ─── Native IndexedDB Vector Store ───────────────────────────────────────────
// Persists document metadata, text chunks, and L2-normalized Float32Array
// embeddings directly in browser IndexedDB (GB-scale disk quota, zero WASM).

const DB_NAME = 'mothership-rag-v1';
const DB_VERSION = 1;
const DOCS_STORE = 'documents';
const CHUNKS_STORE = 'chunks';

interface StoredChunkRecord {
  id: string;
  docId: string;
  index: number;
  text: string;
  page?: number;
  heading?: string;
  scenarioId?: string;
  tokenEstimate: number;
  embeddingBuffer?: ArrayBuffer;
}

function reqToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

function toStoredChunk(chunk: RagEmbeddedChunk): StoredChunkRecord {
  let embeddingBuffer: ArrayBuffer | undefined;
  if (chunk.embedding && chunk.embedding.length > 0) {
    // Slice to an exact tightly-packed ArrayBuffer for clean IndexedDB storage
    const copy = new Float32Array(chunk.embedding.length);
    copy.set(chunk.embedding);
    embeddingBuffer = copy.buffer;
  }
  return {
    id: chunk.id,
    docId: chunk.docId,
    index: chunk.index,
    text: chunk.text,
    page: chunk.page,
    heading: chunk.heading,
    scenarioId: chunk.scenarioId,
    tokenEstimate: chunk.tokenEstimate,
    embeddingBuffer,
  };
}

function fromStoredChunk(record: StoredChunkRecord): RagEmbeddedChunk {
  return {
    id: record.id,
    docId: record.docId,
    index: record.index,
    text: record.text,
    page: record.page,
    heading: record.heading,
    scenarioId: record.scenarioId,
    tokenEstimate: record.tokenEstimate,
    embedding: record.embeddingBuffer ? new Float32Array(record.embeddingBuffer) : undefined,
  };
}

export class IndexedDBVectorStore implements VectorStore {
  private dbPromise: Promise<IDBDatabase> | null = null;
  private persistenceRequested = false;

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;

    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB is unavailable in this environment.'));
        return;
      }

      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(DOCS_STORE)) {
          const docStore = db.createObjectStore(DOCS_STORE, { keyPath: 'id' });
          docStore.createIndex('by_sha256', 'sha256', { unique: false });
          docStore.createIndex('by_category', 'category', { unique: false });
        }
        if (!db.objectStoreNames.contains(CHUNKS_STORE)) {
          const chunkStore = db.createObjectStore(CHUNKS_STORE, { keyPath: 'id' });
          chunkStore.createIndex('by_docId', 'docId', { unique: false });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        this.dbPromise = null;
        reject(request.error || new Error('Failed to open Mothership RAG IndexedDB.'));
      };
    });

    if (!this.persistenceRequested && typeof navigator !== 'undefined' && navigator.storage?.persist) {
      this.persistenceRequested = true;
      void navigator.storage.persist().catch(() => {});
    }

    return this.dbPromise;
  }

  async putDocument(doc: RagDocumentMeta, chunks: RagEmbeddedChunk[]): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction([DOCS_STORE, CHUNKS_STORE], 'readwrite');
    const docStore = tx.objectStore(DOCS_STORE);
    const chunkStore = tx.objectStore(CHUNKS_STORE);

    // Delete any existing chunks for this docId before writing new ones
    const docIndex = chunkStore.index('by_docId');
    const existingKeys = await reqToPromise(docIndex.getAllKeys(doc.id));
    for (const key of existingKeys) {
      chunkStore.delete(key);
    }

    docStore.put({ ...doc });
    for (const chunk of chunks) {
      chunkStore.put(toStoredChunk(chunk));
    }

    await txDone(tx);
  }

  async getDocument(docId: string): Promise<RagDocumentMeta | null> {
    const db = await this.openDb();
    const tx = db.transaction(DOCS_STORE, 'readonly');
    const result = await reqToPromise(tx.objectStore(DOCS_STORE).get(docId));
    return (result as RagDocumentMeta | undefined) || null;
  }

  async getDocumentByHash(sha256: string): Promise<RagDocumentMeta | null> {
    const db = await this.openDb();
    const tx = db.transaction(DOCS_STORE, 'readonly');
    const idx = tx.objectStore(DOCS_STORE).index('by_sha256');
    const result = await reqToPromise(idx.get(sha256));
    return (result as RagDocumentMeta | undefined) || null;
  }

  async listDocuments(): Promise<RagDocumentMeta[]> {
    const db = await this.openDb();
    const tx = db.transaction(DOCS_STORE, 'readonly');
    const docs = (await reqToPromise(tx.objectStore(DOCS_STORE).getAll())) as RagDocumentMeta[];
    return docs.sort((a, b) => b.indexedAt - a.indexedAt);
  }

  async updateDocumentCategory(
    docId: string,
    category: RagDocCategory,
  ): Promise<RagDocumentMeta | null> {
    const db = await this.openDb();
    const tx = db.transaction(DOCS_STORE, 'readwrite');
    const store = tx.objectStore(DOCS_STORE);
    const existing = (await reqToPromise(store.get(docId))) as RagDocumentMeta | undefined;
    if (!existing) return null;
    const updated: RagDocumentMeta = { ...existing, category };
    store.put(updated);
    await txDone(tx);
    return updated;
  }

  async deleteDocument(docId: string): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction([DOCS_STORE, CHUNKS_STORE], 'readwrite');
    tx.objectStore(DOCS_STORE).delete(docId);

    const chunkStore = tx.objectStore(CHUNKS_STORE);
    const keys = await reqToPromise(chunkStore.index('by_docId').getAllKeys(docId));
    for (const key of keys) {
      chunkStore.delete(key);
    }

    await txDone(tx);
  }

  async getChunksByDocIds(docIds: string[]): Promise<RagEmbeddedChunk[]> {
    if (docIds.length === 0) return [];
    const db = await this.openDb();
    const tx = db.transaction(CHUNKS_STORE, 'readonly');
    const idx = tx.objectStore(CHUNKS_STORE).index('by_docId');

    const perDoc = await Promise.all(
      docIds.map((docId) => reqToPromise(idx.getAll(docId)) as Promise<StoredChunkRecord[]>),
    );

    const chunks: RagEmbeddedChunk[] = [];
    for (const list of perDoc) {
      for (const rec of list) {
        chunks.push(fromStoredChunk(rec));
      }
    }
    return chunks;
  }

  async exportDocumentBundle(docId: string): Promise<RagIndexBundle | null> {
    const doc = await this.getDocument(docId);
    if (!doc) return null;
    const chunks = await this.getChunksByDocIds([docId]);
    chunks.sort((a, b) => a.index - b.index);
    return {
      schemaVersion: '1.0.0',
      exportedAt: Date.now(),
      doc,
      chunks: chunks.map((c) => ({
        id: c.id,
        docId: c.docId,
        index: c.index,
        text: c.text,
        page: c.page,
        heading: c.heading,
        scenarioId: c.scenarioId,
        tokenEstimate: c.tokenEstimate,
        embedding: c.embedding ? Array.from(c.embedding) : undefined,
      })),
    };
  }

  async importDocumentBundle(bundle: RagIndexBundle): Promise<RagDocumentMeta> {
    const chunks: RagEmbeddedChunk[] = bundle.chunks.map((c) => ({
      id: c.id,
      docId: c.docId,
      index: c.index,
      text: c.text,
      page: c.page,
      heading: c.heading,
      scenarioId: c.scenarioId,
      tokenEstimate: c.tokenEstimate,
      embedding: c.embedding ? l2Normalize(c.embedding) : undefined,
    }));
    await this.putDocument(bundle.doc, chunks);
    return bundle.doc;
  }

  async getStorageEstimate(): Promise<RagStorageEstimate> {
    const docs = await this.listDocuments();
    let chunkCount = 0;
    let estimatedBytes = 0;
    for (const doc of docs) {
      chunkCount += doc.chunkCount;
      // Approximate UTF-16 text + Float32 vector bytes per chunk
      const vecBytes = (doc.embeddingDimensions || 0) * 4;
      estimatedBytes += doc.chunkCount * (1800 + vecBytes);
    }

    let browserUsageBytes: number | undefined;
    let browserQuotaBytes: number | undefined;
    let persisted: boolean | undefined;

    if (typeof navigator !== 'undefined' && navigator.storage) {
      try {
        if (navigator.storage.estimate) {
          const est = await navigator.storage.estimate();
          browserUsageBytes = est.usage;
          browserQuotaBytes = est.quota;
        }
        if (navigator.storage.persisted) {
          persisted = await navigator.storage.persisted();
        }
      } catch {
        // Storage Manager API optional
      }
    }

    return {
      documentCount: docs.length,
      chunkCount,
      estimatedBytes,
      browserUsageBytes,
      browserQuotaBytes,
      persisted,
    };
  }

  async clear(): Promise<void> {
    const db = await this.openDb();
    const tx = db.transaction([DOCS_STORE, CHUNKS_STORE], 'readwrite');
    tx.objectStore(DOCS_STORE).clear();
    tx.objectStore(CHUNKS_STORE).clear();
    await txDone(tx);
  }
}

/**
 * Create the default browser-local VectorStore (IndexedDB when available, Memory fallback otherwise).
 */
export function createDefaultVectorStore(): VectorStore {
  if (typeof indexedDB !== 'undefined') {
    return new IndexedDBVectorStore();
  }
  return new MemoryVectorStore();
}
