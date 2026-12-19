import {
  ALL_RAG_CATEGORIES,
  type RagDocCategory,
  type RagDocumentMeta,
  type RagEmbeddedChunk,
  type RagIndexBundle,
  type RagStorageEstimate,
} from './types';

// ─── Pluggable Vector Store Interface ────────────────────────────────────────
// Isolates all persistence behind a minimal contract so switching from Native
// IndexedDB to PGlite/pgvector, Orama, or a cloud vector DB requires replacing
// only a single adapter file.

export interface VectorStore {
  putDocument(doc: RagDocumentMeta, chunks: RagEmbeddedChunk[]): Promise<void>;
  getDocument(docId: string): Promise<RagDocumentMeta | null>;
  getDocumentByHash(sha256: string): Promise<RagDocumentMeta | null>;
  listDocuments(): Promise<RagDocumentMeta[]>;
  updateDocumentCategory(docId: string, category: RagDocCategory): Promise<RagDocumentMeta | null>;
  deleteDocument(docId: string): Promise<void>;
  getChunksByDocIds(docIds: string[]): Promise<RagEmbeddedChunk[]>;
  exportDocumentBundle(docId: string): Promise<RagIndexBundle | null>;
  importDocumentBundle(bundle: RagIndexBundle): Promise<RagDocumentMeta>;
  getStorageEstimate(): Promise<RagStorageEstimate>;
  clear(): Promise<void>;
}

// ─── Vector Math Helpers ─────────────────────────────────────────────────────

/**
 * Return an L2-normalized Float32Array so cosine similarity reduces to a dot product.
 */
export function l2Normalize(vec: ArrayLike<number>): Float32Array {
  const out = new Float32Array(vec.length);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 0) {
    const inv = 1 / norm;
    for (let i = 0; i < out.length; i++) {
      out[i] *= inv;
    }
  }
  return out;
}

/**
 * Fast dot product between two equal-length L2-normalized Float32Arrays (= cosine similarity).
 */
export function cosineDotNormalized(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

export function buildDocIdFromHash(sha256: string): string {
  return `doc-${sha256.slice(0, 16)}`;
}

/**
 * Validate an untrusted RagIndexBundle JSON downloaded from Google Drive before importing.
 */
export function validateRagIndexBundle(raw: unknown): RagIndexBundle | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<RagIndexBundle>;
  if (candidate.schemaVersion !== '1.0.0') return null;
  if (!candidate.doc || typeof candidate.doc !== 'object') return null;
  if (!Array.isArray(candidate.chunks)) return null;

  const doc = candidate.doc as Partial<RagDocumentMeta>;
  if (typeof doc.id !== 'string' || !doc.id.trim()) return null;
  if (typeof doc.sha256 !== 'string' || !doc.sha256.trim()) return null;
  if (typeof doc.title !== 'string' || !doc.title.trim()) return null;
  if (!doc.category || !ALL_RAG_CATEGORIES.includes(doc.category)) return null;

  for (const c of candidate.chunks) {
    if (!c || typeof c !== 'object') return null;
    if (typeof c.id !== 'string' || typeof c.docId !== 'string' || typeof c.text !== 'string') {
      return null;
    }
  }

  return candidate as RagIndexBundle;
}

// ─── In-Memory VectorStore (Unit Tests & Fallback) ───────────────────────────

export class MemoryVectorStore implements VectorStore {
  private docs = new Map<string, RagDocumentMeta>();
  private chunksByDoc = new Map<string, RagEmbeddedChunk[]>();

  async putDocument(doc: RagDocumentMeta, chunks: RagEmbeddedChunk[]): Promise<void> {
    this.docs.set(doc.id, { ...doc });
    this.chunksByDoc.set(
      doc.id,
      chunks.map((c) => ({ ...c })),
    );
  }

  async getDocument(docId: string): Promise<RagDocumentMeta | null> {
    const d = this.docs.get(docId);
    return d ? { ...d } : null;
  }

  async getDocumentByHash(sha256: string): Promise<RagDocumentMeta | null> {
    for (const doc of this.docs.values()) {
      if (doc.sha256 === sha256) return { ...doc };
    }
    return null;
  }

  async listDocuments(): Promise<RagDocumentMeta[]> {
    return Array.from(this.docs.values())
      .map((d) => ({ ...d }))
      .sort((a, b) => b.indexedAt - a.indexedAt);
  }

  async updateDocumentCategory(
    docId: string,
    category: RagDocCategory,
  ): Promise<RagDocumentMeta | null> {
    const existing = this.docs.get(docId);
    if (!existing) return null;
    const updated: RagDocumentMeta = { ...existing, category };
    this.docs.set(docId, updated);
    return { ...updated };
  }

  async deleteDocument(docId: string): Promise<void> {
    this.docs.delete(docId);
    this.chunksByDoc.delete(docId);
  }

  async getChunksByDocIds(docIds: string[]): Promise<RagEmbeddedChunk[]> {
    const result: RagEmbeddedChunk[] = [];
    for (const id of docIds) {
      const list = this.chunksByDoc.get(id);
      if (list) result.push(...list);
    }
    return result;
  }

  async exportDocumentBundle(docId: string): Promise<RagIndexBundle | null> {
    const doc = this.docs.get(docId);
    if (!doc) return null;
    const chunks = this.chunksByDoc.get(docId) || [];
    return {
      schemaVersion: '1.0.0',
      exportedAt: Date.now(),
      doc: { ...doc },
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
    return { ...bundle.doc };
  }

  async getStorageEstimate(): Promise<RagStorageEstimate> {
    let chunkCount = 0;
    let estimatedBytes = 0;
    for (const list of this.chunksByDoc.values()) {
      chunkCount += list.length;
      for (const c of list) {
        estimatedBytes += c.text.length * 2 + (c.embedding ? c.embedding.byteLength : 0);
      }
    }
    return {
      documentCount: this.docs.size,
      chunkCount,
      estimatedBytes,
    };
  }

  async clear(): Promise<void> {
    this.docs.clear();
    this.chunksByDoc.clear();
  }
}
