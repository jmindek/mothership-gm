// ─── OpenAI-Compatible LLM Adapter ───────────────────────────────────────────
// Works with the built-in CloudFront/Lambda proxy (/api/llm), LiteLLM, Ollama,
// vLLM, LM Studio, OpenRouter, OpenAI, etc.

export interface LLMConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  temperature?: number;
  maxTokens?: number;
}

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LLMResponse {
  content: string;
  finishReason: string;
}

const DEFAULT_CONFIG: Partial<LLMConfig> = {
  temperature: 0.7,
  maxTokens: 2048,
};

function isHostedOrigin(): boolean {
  if (typeof window === 'undefined' || !window.location?.hostname) {
    return false;
  }
  const host = window.location.hostname;
  return host !== 'localhost' && host !== '127.0.0.1';
}

export function isServerProxyUrl(baseUrl: string): boolean {
  return baseUrl.trim().startsWith('/');
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// Defaults to the server-side /api/llm proxy when hosted on AWS (API key stays
// in SSM Parameter Store), or local LiteLLM when running on localhost.
export const DEFAULT_LITELLM_CONFIG: LLMConfig = isHostedOrigin()
  ? {
      baseUrl: '/api/llm',
      model: '',
      apiKey: '',
      temperature: 0.7,
      maxTokens: 2048,
    }
  : {
      baseUrl: 'http://localhost:4000',
      model: 'qwen-35b-hifi',
      apiKey: '',
      temperature: 0.7,
      maxTokens: 2048,
    };

/**
 * Generate a response from an OpenAI-compatible API or the /api/llm server proxy.
 */
export async function generate(
  config: LLMConfig,
  messages: LLMMessage[],
): Promise<LLMResponse> {
  const base = normalizeBaseUrl(config.baseUrl);
  const url = `${base}/v1/chat/completions`;
  const useProxy = isServerProxyUrl(base);

  const body = {
    model: config.model,
    messages,
    temperature: config.temperature ?? DEFAULT_CONFIG.temperature,
    max_tokens: config.maxTokens ?? DEFAULT_CONFIG.maxTokens,
  };
  const payload = JSON.stringify(body);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  if (useProxy) {
    // Required by CloudFront OAC (SigV4) for POST requests to AWS_IAM Lambda URLs
    headers['x-amz-content-sha256'] = await sha256Hex(payload);
  } else if (config.apiKey) {
    headers['Authorization'] = `Bearer ${config.apiKey}`;
  }

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: payload,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`LLM API error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  const choice = data.choices?.[0];

  if (!choice) {
    throw new Error('LLM response: no choices returned');
  }

  return {
    content: choice.message?.content ?? '',
    finishReason: choice.finish_reason ?? 'stop',
  };
}

/**
 * Check if the configured LLM server or /api/llm proxy is available.
 */
export async function isAvailable(config: LLMConfig): Promise<boolean> {
  try {
    const base = normalizeBaseUrl(config.baseUrl);
    const url = `${base}/v1/models`;
    const headers: Record<string, string> = {};
    if (!isServerProxyUrl(base) && config.apiKey) {
      headers['Authorization'] = `Bearer ${config.apiKey}`;
    }
    const response = await fetch(url, { headers });
    return response.ok;
  } catch {
    return false;
  }
}
