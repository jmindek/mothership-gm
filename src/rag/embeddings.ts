import type { RagConfig } from './types';
import { l2Normalize } from './vector-store';

// ─── oMLX & OpenAI-Compatible Embeddings Provider ────────────────────────────
// Works locally with oMLX (default http://127.0.0.1:8000/v1 via Vite /api/omlx
// proxy or direct URL), Ollama, LM Studio, LiteLLM, and on AWS CloudFront via
// /api/llm/v1/embeddings (CloudFront Lambda OAC SigV4).

export interface EmbeddingProvider {
  embedTexts(
    texts: string[],
    onProgress?: (completed: number, total: number) => void,
  ): Promise<{ vectors: Float32Array[]; model: string; dimensions: number }>;
  embedQuery(query: string): Promise<{ vector: Float32Array; model: string; dimensions: number }>;
  listModels(): Promise<string[]>;
  rerank?(
    query: string,
    documents: string[],
    topN: number,
  ): Promise<Array<{ index: number; score: number }>>;
}

const DEFAULT_BATCH_SIZE = 16;

function isHostedOrigin(): boolean {
  if (typeof window === 'undefined' || !window.location?.hostname) {
    return false;
  }
  const host = window.location.hostname;
  return host !== 'localhost' && host !== '127.0.0.1';
}

export const DEFAULT_RAG_CONFIG: RagConfig = isHostedOrigin()
  ? {
      baseUrl: '/api/llm',
      embeddingModel: '',
      apiKey: '',
      rerankModel: '',
      moduleTopK: 7,
      codexTopK: 3,
      maxContextTokens: 5200,
    }
  : {
      // Same-origin Vite dev proxy -> LITELLM_BASE_URL with LITELLM_API_KEY injected server-side from .env.local
      baseUrl: '/api/llm',
      embeddingModel: '',
      apiKey: '',
      rerankModel: '',
      moduleTopK: 7,
      codexTopK: 3,
      maxContextTokens: 5200,
    };

export function isAwsLlmProxyUrl(baseUrl: string): boolean {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  return clean === '/api/llm' || clean.startsWith('/api/llm/');
}

function normalizeBase(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

export function buildEmbeddingsUrl(baseUrl: string): string {
  const base = normalizeBase(baseUrl);
  if (base.endsWith('/embeddings')) return base;
  if (base.endsWith('/v1')) return `${base}/embeddings`;
  return `${base}/v1/embeddings`;
}

export function buildModelsUrl(baseUrl: string): string {
  const base = normalizeBase(baseUrl);
  if (base.endsWith('/models')) return base;
  if (base.endsWith('/v1')) return `${base}/models`;
  return `${base}/v1/models`;
}

export function buildRerankUrl(baseUrl: string): string {
  const base = normalizeBase(baseUrl);
  if (base.endsWith('/rerank')) return base;
  if (base.endsWith('/v1')) return `${base}/rerank`;
  return `${base}/v1/rerank`;
}

async function sha256TextHex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function canAttemptEmbeddings(config: RagConfig): boolean {
  const base = config.baseUrl.trim();
  if (!base) return false;
  // AWS /api/llm proxy can use server-side SSM default embedding model even when model input is blank
  if (isAwsLlmProxyUrl(base)) return true;
  return Boolean(config.embeddingModel.trim());
}

function formatBearerHeader(rawKey: string): string {
  const trimmed = rawKey.trim();
  return /^bearer\s+/i.test(trimmed) ? trimmed : `Bearer ${trimmed}`;
}

export class OpenAICompatibleEmbeddings implements EmbeddingProvider {
  constructor(
    private readonly config: RagConfig,
    private readonly batchSize = DEFAULT_BATCH_SIZE,
  ) {}

  private async buildPostHeaders(payload: string): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (isAwsLlmProxyUrl(this.config.baseUrl)) {
      headers['x-amz-content-sha256'] = await sha256TextHex(payload);
    } else if (this.config.apiKey?.trim()) {
      headers['Authorization'] = formatBearerHeader(this.config.apiKey);
    }
    return headers;
  }

  async embedTexts(
    texts: string[],
    onProgress?: (completed: number, total: number) => void,
  ): Promise<{ vectors: Float32Array[]; model: string; dimensions: number }> {
    if (texts.length === 0) {
      return { vectors: [], model: this.config.embeddingModel.trim(), dimensions: 0 };
    }
    if (!canAttemptEmbeddings(this.config)) {
      throw new Error('Embedding endpoint or model ID is not configured.');
    }

    const url = buildEmbeddingsUrl(this.config.baseUrl);
    const vectors: Float32Array[] = [];
    let resolvedModel = this.config.embeddingModel.trim();
    let dimensions = 0;

    for (let start = 0; start < texts.length; start += this.batchSize) {
      const batch = texts.slice(start, start + this.batchSize);
      const bodyObj: Record<string, unknown> = { input: batch };
      if (this.config.embeddingModel.trim()) {
        bodyObj.model = this.config.embeddingModel.trim();
      }
      const payload = JSON.stringify(bodyObj);
      const headers = await this.buildPostHeaders(payload);

      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: payload,
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(`Embeddings API error (${response.status}): ${errText.slice(0, 240)}`);
      }

      const json = (await response.json()) as {
        model?: string;
        data?: Array<{ index?: number; embedding?: number[] }>;
      };

      if (!Array.isArray(json.data) || json.data.length !== batch.length) {
        throw new Error('Embeddings API returned an unexpected number of vectors.');
      }

      if (json.model) {
        resolvedModel = json.model;
      }

      // OpenAI schema allows out-of-order data items indexed by `index`
      const sorted = [...json.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      for (const item of sorted) {
        if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
          throw new Error('Embeddings API returned an empty embedding vector.');
        }
        const normalized = l2Normalize(item.embedding);
        if (dimensions === 0) {
          dimensions = normalized.length;
        }
        vectors.push(normalized);
      }

      onProgress?.(Math.min(start + batch.length, texts.length), texts.length);
    }

    return { vectors, model: resolvedModel, dimensions };
  }

  async embedQuery(
    query: string,
  ): Promise<{ vector: Float32Array; model: string; dimensions: number }> {
    const res = await this.embedTexts([query]);
    return {
      vector: res.vectors[0],
      model: res.model,
      dimensions: res.dimensions,
    };
  }

  async listModels(): Promise<string[]> {
    const base = this.config.baseUrl.trim();
    if (!base) return [];
    const url = buildModelsUrl(base);
    const headers: Record<string, string> = {};
    if (!isAwsLlmProxyUrl(base) && this.config.apiKey?.trim()) {
      headers['Authorization'] = formatBearerHeader(this.config.apiKey);
    }

    const res = await fetch(url, { headers });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).trim().slice(0, 200);
      throw new Error(
        `Failed to fetch models from ${url} (${res.status})${detail ? `: ${detail}` : ''}`,
      );
    }
    const json = (await res.json()) as {
      defaultEmbeddingModel?: string;
      data?: Array<{ id?: string }>;
    };

    const ids = new Set<string>();
    if (json.defaultEmbeddingModel) ids.add(json.defaultEmbeddingModel);
    for (const item of json.data || []) {
      if (typeof item.id === 'string' && item.id.trim()) {
        ids.add(item.id.trim());
      }
    }
    return Array.from(ids);
  }

  async rerank(
    query: string,
    documents: string[],
    topN: number,
  ): Promise<Array<{ index: number; score: number }>> {
    const rerankModel = this.config.rerankModel?.trim();
    if (!rerankModel || documents.length === 0) {
      return [];
    }

    const url = buildRerankUrl(this.config.baseUrl);
    const payload = JSON.stringify({
      model: rerankModel,
      query,
      documents,
      top_n: Math.min(topN, documents.length),
    });
    const headers = await this.buildPostHeaders(payload);

    const res = await fetch(url, { method: 'POST', headers, body: payload });
    if (!res.ok) {
      throw new Error(`Rerank API error (${res.status})`);
    }
    const json = (await res.json()) as {
      results?: Array<{ index?: number; relevance_score?: number; score?: number }>;
    };

    return (json.results || [])
      .filter((r) => typeof r.index === 'number')
      .map((r) => ({
        index: r.index as number,
        score: Number(r.relevance_score ?? r.score ?? 0),
      }))
      .sort((a, b) => b.score - a.score);
  }
}
