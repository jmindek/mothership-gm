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
  /** True when a reasoning/thinking model returned reasoning_content with empty final content */
  exhaustedInReasoning?: boolean;
}

const DEFAULT_CONFIG: Partial<LLMConfig> = {
  temperature: 0.7,
  maxTokens: 6144,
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

function buildChatCompletionsUrl(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl);
  if (base.endsWith('/chat/completions')) return base;
  if (base.endsWith('/v1')) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

function buildModelsListUrl(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl);
  if (base.endsWith('/models')) return base;
  if (base.endsWith('/v1')) return `${base}/models`;
  return `${base}/v1/models`;
}

function isAwsLlmProxy(baseUrl: string): boolean {
  const clean = normalizeBaseUrl(baseUrl);
  return clean === '/api/llm' || clean.startsWith('/api/llm/');
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// Defaults to the same-origin /api/llm proxy in BOTH environments:
// - Hosted AWS: CloudFront OAC -> LlmProxyFunction (API key stays in SSM SecureString)
// - Local dev:  Vite server proxy -> LITELLM_BASE_URL (API key stays in .env.local LITELLM_API_KEY)
export const DEFAULT_LITELLM_CONFIG: LLMConfig = isHostedOrigin()
  ? {
      baseUrl: '/api/llm',
      model: '',
      apiKey: '',
      temperature: 0.7,
      maxTokens: 6144,
    }
  : {
      baseUrl: '/api/llm',
      model: 'qwen-35b-hifi',
      apiKey: '',
      temperature: 0.7,
      maxTokens: 6144,
    };

function stripThinkBlocks(text: string): string {
  // Remove complete <think>...</think> blocks and any unclosed trailing <think>... block
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

/**
 * Generate a response from an OpenAI-compatible API or the /api/llm server proxy.
 */
export async function generate(
  config: LLMConfig,
  messages: LLMMessage[],
): Promise<LLMResponse> {
  const url = buildChatCompletionsUrl(config.baseUrl);
  const useAwsProxy = isAwsLlmProxy(config.baseUrl);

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

  if (useAwsProxy) {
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

  const rawContent = typeof choice.message?.content === 'string' ? choice.message.content : '';
  const cleanedContent = stripThinkBlocks(rawContent);
  const hasReasoning = Boolean(
    (typeof choice.message?.reasoning_content === 'string' && choice.message.reasoning_content.trim()) ||
      (typeof choice.message?.reasoning === 'string' && choice.message.reasoning.trim()) ||
      /<think>/i.test(rawContent),
  );
  const finishReason = choice.finish_reason ?? 'stop';

  return {
    content: cleanedContent,
    finishReason,
    exhaustedInReasoning: !cleanedContent && (hasReasoning || finishReason === 'length'),
  };
}

/**
 * Check if the configured LLM server or /api/llm proxy is available.
 */
export async function isAvailable(config: LLMConfig): Promise<boolean> {
  try {
    const url = buildModelsListUrl(config.baseUrl);
    const headers: Record<string, string> = {};
    if (!isAwsLlmProxy(config.baseUrl) && config.apiKey) {
      headers['Authorization'] = `Bearer ${config.apiKey}`;
    }
    const response = await fetch(url, { headers });
    return response.ok;
  } catch {
    return false;
  }
}
