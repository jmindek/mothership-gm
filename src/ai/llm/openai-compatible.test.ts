import { describe, it, expect, vi, afterEach } from 'vitest';
import { generate, isAvailable, isServerProxyUrl } from './openai-compatible';

describe('openai-compatible LLM adapter', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('detects same-origin proxy base URLs', () => {
    expect(isServerProxyUrl('/api/llm')).toBe(true);
    expect(isServerProxyUrl('http://localhost:4000')).toBe(false);
    expect(isServerProxyUrl('https://openrouter.ai/api')).toBe(false);
  });

  it('attaches x-amz-content-sha256 and omits Authorization for /api/llm proxy', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'Airlock sealed.' }, finish_reason: 'stop' }],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await generate(
      { baseUrl: '/api/llm/', model: '', apiKey: 'should-not-be-sent' },
      [{ role: 'user', content: 'Check hull pressure' }],
    );

    expect(result.content).toBe('Airlock sealed.');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/llm/v1/chat/completions');
    expect(init.headers['Authorization']).toBeUndefined();
    expect(init.headers['x-amz-content-sha256']).toMatch(/^[a-f0-9]{64}$/);
  });

  it('sends Bearer token without x-amz-content-sha256 for external endpoints', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'Motion detected.' }, finish_reason: 'stop' }],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await generate(
      { baseUrl: 'https://api.example.com', model: 'test-model', apiKey: 'test-key' },
      [{ role: 'user', content: 'Scan corridor' }],
    );

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.example.com/v1/chat/completions');
    expect(init.headers['Authorization']).toBe('Bearer test-key');
    expect(init.headers['x-amz-content-sha256']).toBeUndefined();
  });

  it('checks /v1/models without Authorization header for /api/llm proxy', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);

    const ok = await isAvailable({ baseUrl: '/api/llm', model: '', apiKey: 'ignored' });
    expect(ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/llm/v1/models');
    expect(init.headers['Authorization']).toBeUndefined();
  });

  it('strips <think> blocks and flags exhaustedInReasoning when content is empty', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: { content: '<think>checking module room 2</think>The corridor is quiet.' },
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
              message: { content: '', reasoning_content: 'long chain of thought cut off...' },
              finish_reason: 'length',
            },
          ],
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const stripped = await generate(
      { baseUrl: '/api/llm', model: 'qwen-35b-hifi' },
      [{ role: 'user', content: 'Look around' }],
    );
    expect(stripped.content).toBe('The corridor is quiet.');
    expect(stripped.exhaustedInReasoning).toBe(false);

    const exhausted = await generate(
      { baseUrl: '/api/llm', model: 'qwen-35b-hifi' },
      [{ role: 'user', content: 'Scan corridor' }],
    );
    expect(exhausted.content).toBe('');
    expect(exhausted.exhaustedInReasoning).toBe(true);
  });
});
