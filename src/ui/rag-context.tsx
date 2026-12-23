import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
} from 'react';
import { createDefaultVectorStore } from '../rag/indexeddb-store';
import {
  DEFAULT_RAG_CONFIG,
  OpenAICompatibleEmbeddings,
} from '../rag/embeddings';
import { RagRetriever } from '../rag/retriever';
import {
  ingestPdfDocument,
  ingestTextDocument,
  reembedDocument,
  reconstructAdventureFromIndexedDoc,
  type IngestResult,
  type IngestSourceMeta,
} from '../rag/ingestion';
import type {
  RagConfig,
  RagDocCategory,
  RagDocumentMeta,
  RagIndexBundle,
  RagIngestProgress,
  RagSearchQuery,
  RagSearchResponse,
  RagStorageEstimate,
} from '../rag/types';
import type { Adventure } from '../types';

const RAG_CONFIG_STORAGE_KEY = 'mothership-rag-config';

function loadPersistedRagConfig(): RagConfig {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_RAG_CONFIG;
    const raw = localStorage.getItem(RAG_CONFIG_STORAGE_KEY);
    if (!raw) return DEFAULT_RAG_CONFIG;
    const parsed = JSON.parse(raw) as Partial<RagConfig>;
    // Migrate previous direct-host local defaults to the server-authenticated /api/llm proxy
    const rawBase = typeof parsed.baseUrl === 'string' ? parsed.baseUrl.trim() : '';
    const isLegacyLocalDefault =
      rawBase === '/api/omlx/v1' ||
      rawBase === 'http://localhost:4000' ||
      rawBase === 'http://127.0.0.1:4000';
    const persistedBase =
      rawBase && !isLegacyLocalDefault ? rawBase : DEFAULT_RAG_CONFIG.baseUrl;
    return {
      ...DEFAULT_RAG_CONFIG,
      baseUrl: persistedBase,
      embeddingModel: typeof parsed.embeddingModel === 'string' ? parsed.embeddingModel : DEFAULT_RAG_CONFIG.embeddingModel,
      rerankModel: typeof parsed.rerankModel === 'string' ? parsed.rerankModel : DEFAULT_RAG_CONFIG.rerankModel,
      moduleTopK:
        typeof parsed.moduleTopK === 'number' && parsed.moduleTopK > 5
          ? parsed.moduleTopK
          : DEFAULT_RAG_CONFIG.moduleTopK,
      codexTopK: typeof parsed.codexTopK === 'number' && parsed.codexTopK >= 0 ? parsed.codexTopK : DEFAULT_RAG_CONFIG.codexTopK,
      maxContextTokens:
        typeof parsed.maxContextTokens === 'number' && parsed.maxContextTokens > 3200
          ? parsed.maxContextTokens
          : DEFAULT_RAG_CONFIG.maxContextTokens,
      // Never persist API keys to localStorage
      apiKey: '',
    };
  } catch {
    return DEFAULT_RAG_CONFIG;
  }
}

function savePersistedRagConfig(cfg: RagConfig): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const { apiKey: _omitApiKey, ...safeCfg } = cfg;
    localStorage.setItem(RAG_CONFIG_STORAGE_KEY, JSON.stringify(safeCfg));
  } catch {
    // Non-fatal
  }
}

export interface RagContextValue {
  config: RagConfig;
  documents: RagDocumentMeta[];
  storageEstimate: RagStorageEstimate | null;
  gmMode: boolean;
  setGmMode: (enabled: boolean) => void;
  ingestProgress: RagIngestProgress | null;
  busy: boolean;
  retriever: RagRetriever;
  updateConfig: (next: RagConfig) => void;
  refreshLibrary: () => Promise<RagDocumentMeta[]>;
  fetchAvailableModels: (overrideConfig?: RagConfig) => Promise<string[]>;
  testEmbeddings: (
    overrideConfig?: RagConfig,
  ) => Promise<{ ok: boolean; dimensions?: number; model?: string; error?: string }>;
  ingestPdf: (
    buffer: ArrayBuffer,
    meta: IngestSourceMeta,
    onProgress?: (progress: RagIngestProgress) => void,
  ) => Promise<IngestResult>;
  ingestText: (
    text: string,
    meta: IngestSourceMeta,
    onProgress?: (progress: RagIngestProgress) => void,
  ) => Promise<IngestResult>;
  reembedDoc: (docId: string) => Promise<IngestResult | null>;
  updateCategory: (docId: string, category: RagDocCategory) => Promise<void>;
  deleteDoc: (docId: string) => Promise<void>;
  search: (query: Omit<RagSearchQuery, 'gmMode'> & { gmMode?: boolean }) => Promise<RagSearchResponse>;
  reconstructAdventure: (docId: string) => Promise<Adventure | null>;
  exportDocBundle: (docId: string) => Promise<RagIndexBundle | null>;
  importDocBundle: (bundle: RagIndexBundle) => Promise<RagDocumentMeta>;
}

const RagContext = createContext<RagContextValue | null>(null);

export function RagProvider({ children }: { children: React.ReactNode }) {
  const storeRef = useRef(createDefaultVectorStore());
  const [config, setConfig] = useState<RagConfig>(() => loadPersistedRagConfig());
  const configRef = useRef<RagConfig>(config);
  configRef.current = config;

  const retrieverRef = useRef<RagRetriever>(
    new RagRetriever(storeRef.current, () => configRef.current),
  );

  const [documents, setDocuments] = useState<RagDocumentMeta[]>([]);
  const [storageEstimate, setStorageEstimate] = useState<RagStorageEstimate | null>(null);
  const [gmMode, setGmMode] = useState<boolean>(false);
  const [ingestProgress, setIngestProgress] = useState<RagIngestProgress | null>(null);
  const [busy, setBusy] = useState<boolean>(false);

  const refreshLibrary = useCallback(async (): Promise<RagDocumentMeta[]> => {
    const [docs, est] = await Promise.all([
      storeRef.current.listDocuments(),
      storeRef.current.getStorageEstimate(),
    ]);
    setDocuments(docs);
    setStorageEstimate(est);
    return docs;
  }, []);

  useEffect(() => {
    void refreshLibrary().catch(() => {});
  }, [refreshLibrary]);

  const updateConfig = useCallback((next: RagConfig) => {
    configRef.current = next;
    setConfig(next);
    savePersistedRagConfig(next);
  }, []);

  const fetchAvailableModels = useCallback(async (overrideConfig?: RagConfig): Promise<string[]> => {
    const provider = new OpenAICompatibleEmbeddings(overrideConfig || configRef.current);
    return provider.listModels();
  }, []);

  const testEmbeddings = useCallback(
    async (
      overrideConfig?: RagConfig,
    ): Promise<{ ok: boolean; dimensions?: number; model?: string; error?: string }> => {
      try {
        const provider = new OpenAICompatibleEmbeddings(overrideConfig || configRef.current);
        const res = await provider.embedQuery('Mothership sci-fi horror survival probe');
        return { ok: true, dimensions: res.dimensions, model: res.model };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Embeddings connection failed',
        };
      }
    },
    [],
  );

  const ingestPdf = useCallback(
    async (
      buffer: ArrayBuffer,
      meta: IngestSourceMeta,
      onProgress?: (progress: RagIngestProgress) => void,
    ): Promise<IngestResult> => {
      setBusy(true);
      try {
        const res = await ingestPdfDocument(
          storeRef.current,
          configRef.current,
          buffer,
          meta,
          (prog) => {
            setIngestProgress(prog);
            onProgress?.(prog);
          },
        );
        await refreshLibrary();
        return res;
      } finally {
        setBusy(false);
        setIngestProgress(null);
      }
    },
    [refreshLibrary],
  );

  const ingestText = useCallback(
    async (
      text: string,
      meta: IngestSourceMeta,
      onProgress?: (progress: RagIngestProgress) => void,
    ): Promise<IngestResult> => {
      setBusy(true);
      try {
        const res = await ingestTextDocument(
          storeRef.current,
          configRef.current,
          text,
          meta,
          (prog) => {
            setIngestProgress(prog);
            onProgress?.(prog);
          },
        );
        await refreshLibrary();
        return res;
      } finally {
        setBusy(false);
        setIngestProgress(null);
      }
    },
    [refreshLibrary],
  );

  const reembedDoc = useCallback(
    async (docId: string): Promise<IngestResult | null> => {
      setBusy(true);
      try {
        const res = await reembedDocument(
          storeRef.current,
          configRef.current,
          docId,
          (prog) => setIngestProgress(prog),
        );
        await refreshLibrary();
        return res;
      } finally {
        setBusy(false);
        setIngestProgress(null);
      }
    },
    [refreshLibrary],
  );

  const updateCategory = useCallback(
    async (docId: string, category: RagDocCategory): Promise<void> => {
      await storeRef.current.updateDocumentCategory(docId, category);
      await refreshLibrary();
    },
    [refreshLibrary],
  );

  const deleteDoc = useCallback(
    async (docId: string): Promise<void> => {
      await storeRef.current.deleteDocument(docId);
      await refreshLibrary();
    },
    [refreshLibrary],
  );

  const search = useCallback(
    async (
      query: Omit<RagSearchQuery, 'gmMode'> & { gmMode?: boolean },
    ): Promise<RagSearchResponse> => {
      return retrieverRef.current.search({
        ...query,
        gmMode: query.gmMode ?? gmMode,
      });
    },
    [gmMode],
  );

  const reconstructAdventure = useCallback(async (docId: string): Promise<Adventure | null> => {
    return reconstructAdventureFromIndexedDoc(storeRef.current, docId);
  }, []);

  const exportDocBundle = useCallback(async (docId: string): Promise<RagIndexBundle | null> => {
    return storeRef.current.exportDocumentBundle(docId);
  }, []);

  const importDocBundle = useCallback(
    async (bundle: RagIndexBundle): Promise<RagDocumentMeta> => {
      const meta = await storeRef.current.importDocumentBundle(bundle);
      await refreshLibrary();
      return meta;
    },
    [refreshLibrary],
  );

  const value = useMemo<RagContextValue>(
    () => ({
      config,
      documents,
      storageEstimate,
      gmMode,
      setGmMode,
      ingestProgress,
      busy,
      retriever: retrieverRef.current,
      updateConfig,
      refreshLibrary,
      fetchAvailableModels,
      testEmbeddings,
      ingestPdf,
      ingestText,
      reembedDoc,
      updateCategory,
      deleteDoc,
      search,
      reconstructAdventure,
      exportDocBundle,
      importDocBundle,
    }),
    [
      config,
      documents,
      storageEstimate,
      gmMode,
      ingestProgress,
      busy,
      updateConfig,
      refreshLibrary,
      fetchAvailableModels,
      testEmbeddings,
      ingestPdf,
      ingestText,
      reembedDoc,
      updateCategory,
      deleteDoc,
      search,
      reconstructAdventure,
      exportDocBundle,
      importDocBundle,
    ],
  );

  return <RagContext.Provider value={value}>{children}</RagContext.Provider>;
}

export function useRag(): RagContextValue {
  const ctx = useContext(RagContext);
  if (!ctx) {
    throw new Error('useRag must be used inside RagProvider.');
  }
  return ctx;
}
