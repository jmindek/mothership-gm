import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildEmbeddingsUrl,
  buildModelsUrl,
  buildRerankUrl,
  OpenAICompatibleEmbeddings,
} from './embeddings';
import type { RagConfig } from './types';

function baseConfig(overrides: Partial<RagConfig> = {}): RagConfig {
  return {
    baseUrl: 'http://localhost:4000',
    embeddingModel: 'bge-small-en-v1.5',
    apiKey: '',
    rerankModel: '',
    moduleTopK: 5,
    codexTopK: 3,
    maxContextTokens: 3200,
    ...overrides,
  };
}

describe('oMLX / OpenAI-compatible embeddings client', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('normalizes oMLX /v1, Vite proxy, and AWS /api/llm URLs without duplicate /v1', () => {
    expect(buildEmbeddingsUrl('http://127.0.0.1:8000/v1')).toBe('http://127.0.0.1:8000/v1/embeddings');
    expect(buildEmbeddingsUrl('http://127.0.0.1:8000')).toBe('http://127.0.0.1:8000/v1/embeddings');
    expect(buildEmbeddingsUrl('/api/omlx/v1/')).toBe('/api/omlx/v1/embeddings');
    expect(buildEmbeddingsUrl('/api/llm')).toBe('/api/llm/v1/embeddings');
    expect(buildModelsUrl('http://127.0.0.1:8000/v1')).toBe('http://127.0.0.1:8000/v1/models');
    expect(buildRerankUrl('/api/omlx/v1')).toBe('/api/omlx/v1/rerank');
  });

  it('batches texts, sorts out-of-order OpenAI indices, and L2-normalizes vectors', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          model: 'bge-small-en-v1.5',
          data: [
            { index: 1, embedding: [0, 4] },
            { index: 0, embedding: [3, 4] },
          ],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          model: 'bge-small-en-v1.5',
          data: [{ index: 0, embedding: [5, 0] }],
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OpenAICompatibleEmbeddings(baseConfig(), 2);
    const res = await provider.embedTexts(['first', 'second', 'third']);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.dimensions).toBe(2);
    expect(res.vectors).toHaveLength(3);
    // [3, 4] normalized -> [0.6, 0.8]
    expect(res.vectors[0][0]).toBeCloseTo(0.6, 5);
    expect(res.vectors[0][1]).toBeCloseTo(0.8, 5);
    // [0, 4] normalized -> [0, 1]
    expect(res.vectors[1][1]).toBeCloseTo(1, 5);
    // [5, 0] normalized -> [1, 0]
    expect(res.vectors[2][0]).toBeCloseTo(1, 5);
    // Local /api/omlx should NOT send AWS SigV4 header
    expect(fetchMock.mock.calls[0][1].headers['x-amz-content-sha256']).toBeUndefined();
  });

  it('attaches x-amz-content-sha256 for AWS /api/llm proxy requests', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        model: 'openai/text-embedding-3-small',
        data: [{ index: 0, embedding: [1, 0, 0] }],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OpenAICompatibleEmbeddings(
      baseConfig({ baseUrl: '/api/llm', embeddingModel: '' }),
    );
    const res = await provider.embedQuery('stress check');

    expect(res.dimensions).toBe(3);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/llm/v1/embeddings');
    expect(fetchMock.mock.calls[0][1].headers['x-amz-content-sha256']).toMatch(/^[a-f0-9]{64}$/);
  });

  it('supports oMLX /v1/rerank endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        results: [
          { index: 1, relevance_score: 0.94 },
          { index: 0, relevance_score: 0.31 },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OpenAICompatibleEmbeddings(
      baseConfig({ rerankModel: 'bge-reranker-v2-m3' }),
    );
    const ranked = await provider.rerank('Carc weakness', ['doc A', 'doc B'], 2);

    expect(ranked).toEqual([
      { index: 1, score: 0.94 },
      { index: 0, score: 0.31 },
    ]);
  });

  it('sends Authorization Bearer token for LiteLLM localhost:4000 listModels and embedQuery', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [{ id: 'qwen3-embedding-0.6b' }] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          model: 'qwen3-embedding-0.6b',
          data: [{ index: 0, embedding: [1, 0] }],
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const provider = new OpenAICompatibleEmbeddings(
      baseConfig({
        baseUrl: 'http://localhost:4000',
        embeddingModel: 'qwen3-embedding-0.6b',
        apiKey: 'Bearer litellm-local-token',
      }),
    );

    const models = await provider.listModels();
    expect(models).toEqual(['qwen3-embedding-0.6b']);
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:4000/v1/models');
    expect(fetchMock.mock.calls[0][1].headers['Authorization']).toBe('Bearer litellm-local-token');

    await provider.embedQuery('Carc');
    expect(fetchMock.mock.calls[1][0]).toBe('http://localhost:4000/v1/embeddings');
    expect(fetchMock.mock.calls[1][1].headers['Authorization']).toBe('Bearer litellm-local-token');
    expect(fetchMock.mock.calls[1][1].headers['x-amz-content-sha256']).toBeUndefined();
  });
});
