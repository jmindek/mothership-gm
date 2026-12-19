import React, { createContext, useContext, useState, useCallback, useRef, useMemo } from 'react';
import {
  resolveGDriveConfig,
  isGDriveConfigured,
  type GDriveConfig,
} from '../integrations/gdrive/config';
import {
  isTokenFresh,
  requestDriveAccessToken,
  revokeDriveAccessToken,
  type GDriveAuthToken,
} from '../integrations/gdrive/auth';
import {
  pickDrivePdf,
  pickDriveCodexFile,
  loadPickerPrefs,
  savePickerPrefs,
  type DrivePickerViewMode,
  type GDrivePickerPrefs,
} from '../integrations/gdrive/picker';
import {
  GDriveApiError,
  getDriveUserProfile,
  downloadDrivePdf,
  downloadDriveCodexFile,
  ensureSavesFolder,
  ensureIndexesFolder,
  listCloudSaves,
  listCloudIndexes as listDriveIndexesApi,
  uploadCloudSave,
  uploadCloudIndex as uploadDriveIndexApi,
  downloadCloudSave,
  downloadCloudIndex as downloadDriveIndexApi,
  deleteCloudSave,
  type DriveUserProfile,
  type DownloadedDrivePdf,
  type DownloadedDriveCodexFile,
  type CloudSaveSummary,
  type CloudIndexSummary,
} from '../integrations/gdrive/drive-api';
import type { RagIndexBundle } from '../rag/types';
import type { SaveState } from '../types';

export interface GDriveContextValue {
  config: GDriveConfig;
  configured: boolean;
  connected: boolean;
  busy: boolean;
  syncing: boolean;
  error: string | null;
  userProfile: DriveUserProfile | null;
  cloudSaves: CloudSaveSummary[];
  pickerPrefs: GDrivePickerPrefs;
  setPickerViewMode: (mode: DrivePickerViewMode) => void;
  clearLastPickerFolder: () => void;
  clearError: () => void;
  setRuntimeOverride: (override: Partial<Pick<GDriveConfig, 'clientId' | 'apiKey'>>) => void;
  connect: (prompt?: '' | 'consent' | 'select_account') => Promise<string | null>;
  disconnect: () => Promise<void>;
  refreshCloudSaves: () => Promise<CloudSaveSummary[]>;
  pickAndDownloadPdf: () => Promise<DownloadedDrivePdf | null>;
  pickAndDownloadCodexFile: () => Promise<DownloadedDriveCodexFile | null>;
  syncSaveToCloud: (saveState: SaveState, options?: { silent?: boolean }) => Promise<CloudSaveSummary | null>;
  loadSaveFromCloud: (fileId: string) => Promise<SaveState | null>;
  deleteSaveFromCloud: (fileId: string) => Promise<boolean>;
  listCloudIndexes: () => Promise<CloudIndexSummary[]>;
  uploadCloudIndex: (bundle: RagIndexBundle, existingFileId?: string) => Promise<CloudIndexSummary | null>;
  downloadCloudIndex: (fileId: string) => Promise<RagIndexBundle | null>;
}

const GDriveContext = createContext<GDriveContextValue | null>(null);

export function GDriveProvider({ children }: { children: React.ReactNode }) {
  const [runtimeOverride, setRuntimeOverrideState] = useState<
    Partial<Pick<GDriveConfig, 'clientId' | 'apiKey'>> | undefined
  >(undefined);
  const [token, setToken] = useState<GDriveAuthToken | null>(null);
  const [userProfile, setUserProfile] = useState<DriveUserProfile | null>(null);
  const [cloudSaves, setCloudSaves] = useState<CloudSaveSummary[]>([]);
  const [pickerPrefs, setPickerPrefs] = useState<GDrivePickerPrefs>(() => loadPickerPrefs());
  const pickerPrefsRef = useRef<GDrivePickerPrefs>(pickerPrefs);
  pickerPrefsRef.current = pickerPrefs;
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const tokenRef = useRef<GDriveAuthToken | null>(null);
  const rootFolderIdRef = useRef<string | null>(null);
  const savesFolderIdRef = useRef<string | null>(null);
  const indexesFolderIdRef = useRef<string | null>(null);
  const cloudSavesRef = useRef<CloudSaveSummary[]>([]);

  const config = useMemo(() => resolveGDriveConfig(runtimeOverride), [runtimeOverride]);
  const configured = useMemo(() => isGDriveConfigured(config), [config]);
  const connected = isTokenFresh(token);

  const clearSessionState = useCallback(() => {
    tokenRef.current = null;
    rootFolderIdRef.current = null;
    savesFolderIdRef.current = null;
    indexesFolderIdRef.current = null;
    cloudSavesRef.current = [];
    setToken(null);
    setUserProfile(null);
    setCloudSaves([]);
  }, []);

  const handleApiError = useCallback(
    (err: unknown, silent = false) => {
      if (err instanceof GDriveApiError && err.code === 'UNAUTHORIZED') {
        clearSessionState();
      }
      const message = err instanceof Error ? err.message : 'Google Drive operation failed.';
      if (!silent) {
        setError(message);
      }
      return message;
    },
    [clearSessionState],
  );

  const ensureFolderId = useCallback(async (accessToken: string): Promise<string> => {
    if (savesFolderIdRef.current) return savesFolderIdRef.current;
    const { rootFolderId, savesFolderId } = await ensureSavesFolder(accessToken);
    rootFolderIdRef.current = rootFolderId;
    savesFolderIdRef.current = savesFolderId;
    return savesFolderId;
  }, []);

  const ensureIndexesFolderId = useCallback(async (accessToken: string): Promise<string> => {
    if (indexesFolderIdRef.current) return indexesFolderIdRef.current;
    const { rootFolderId, indexesFolderId } = await ensureIndexesFolder(
      accessToken,
      rootFolderIdRef.current || undefined,
    );
    rootFolderIdRef.current = rootFolderId;
    indexesFolderIdRef.current = indexesFolderId;
    return indexesFolderId;
  }, []);

  const loadCloudSaveListWithToken = useCallback(
    async (accessToken: string): Promise<CloudSaveSummary[]> => {
      const folderId = await ensureFolderId(accessToken);
      const list = await listCloudSaves(accessToken, folderId);
      cloudSavesRef.current = list;
      setCloudSaves(list);
      return list;
    },
    [ensureFolderId],
  );

  const connect = useCallback(
    async (prompt: '' | 'consent' | 'select_account' = ''): Promise<string | null> => {
      if (!configured) {
        setError('Google Drive is not configured. Set VITE_GOOGLE_CLIENT_ID and VITE_GOOGLE_API_KEY.');
        return null;
      }

      setBusy(true);
      setError(null);
      try {
        const newToken = await requestDriveAccessToken(config.clientId, prompt);
        tokenRef.current = newToken;
        setToken(newToken);

        // Fetch profile + existing cloud saves in parallel (best-effort profile)
        const [profileResult, savesResult] = await Promise.allSettled([
          getDriveUserProfile(newToken.accessToken),
          loadCloudSaveListWithToken(newToken.accessToken),
        ]);

        if (profileResult.status === 'fulfilled') {
          setUserProfile(profileResult.value);
        }
        if (savesResult.status === 'rejected') {
          handleApiError(savesResult.reason);
        }

        return newToken.accessToken;
      } catch (err) {
        handleApiError(err);
        return null;
      } finally {
        setBusy(false);
      }
    },
    [configured, config.clientId, loadCloudSaveListWithToken, handleApiError],
  );

  const ensureValidAccessToken = useCallback(async (): Promise<string | null> => {
    if (isTokenFresh(tokenRef.current)) {
      return tokenRef.current!.accessToken;
    }
    return connect('');
  }, [connect]);

  const disconnect = useCallback(async () => {
    const activeToken = tokenRef.current?.accessToken || '';
    setBusy(true);
    setError(null);
    try {
      if (activeToken) {
        await revokeDriveAccessToken(activeToken);
      }
    } finally {
      clearSessionState();
      setBusy(false);
    }
  }, [clearSessionState]);

  const refreshCloudSaves = useCallback(async (): Promise<CloudSaveSummary[]> => {
    if (!isTokenFresh(tokenRef.current)) return [];
    setSyncing(true);
    setError(null);
    try {
      return await loadCloudSaveListWithToken(tokenRef.current!.accessToken);
    } catch (err) {
      handleApiError(err);
      return cloudSavesRef.current;
    } finally {
      setSyncing(false);
    }
  }, [loadCloudSaveListWithToken, handleApiError]);

  const updatePickerPrefs = useCallback((next: GDrivePickerPrefs) => {
    pickerPrefsRef.current = next;
    setPickerPrefs(next);
    savePickerPrefs(next);
  }, []);

  const setPickerViewMode = useCallback(
    (mode: DrivePickerViewMode) => {
      updatePickerPrefs({ ...pickerPrefsRef.current, viewMode: mode });
    },
    [updatePickerPrefs],
  );

  const clearLastPickerFolder = useCallback(() => {
    updatePickerPrefs({ viewMode: pickerPrefsRef.current.viewMode, lastFolderId: undefined });
  }, [updatePickerPrefs]);

  const pickAndDownloadPdf = useCallback(async (): Promise<DownloadedDrivePdf | null> => {
    if (!configured) {
      setError('Google Drive is not configured.');
      return null;
    }

    setBusy(true);
    setError(null);
    try {
      const accessToken = await ensureValidAccessToken();
      if (!accessToken) return null;

      const picked = await pickDrivePdf({
        accessToken,
        apiKey: config.apiKey,
        appId: config.appId,
        viewMode: pickerPrefsRef.current.viewMode,
        lastFolderId: pickerPrefsRef.current.lastFolderId,
      });
      if (!picked) return null;

      const downloaded = await downloadDrivePdf(accessToken, picked.fileId);
      const folderId = picked.parentId || downloaded.parentId;
      if (folderId && folderId !== pickerPrefsRef.current.lastFolderId) {
        updatePickerPrefs({ ...pickerPrefsRef.current, lastFolderId: folderId });
      }
      return downloaded;
    } catch (err) {
      handleApiError(err);
      return null;
    } finally {
      setBusy(false);
    }
  }, [configured, ensureValidAccessToken, config.apiKey, config.appId, handleApiError, updatePickerPrefs]);

  const syncSaveToCloud = useCallback(
    async (
      saveState: SaveState,
      options: { silent?: boolean } = {},
    ): Promise<CloudSaveSummary | null> => {
      const activeToken = isTokenFresh(tokenRef.current)
        ? tokenRef.current!.accessToken
        : options.silent
        ? null
        : await ensureValidAccessToken();

      if (!activeToken) return null;

      setSyncing(true);
      if (!options.silent) setError(null);
      try {
        const folderId = await ensureFolderId(activeToken);
        const existing = cloudSavesRef.current.find((s) => s.gameId === saveState.game.id);
        const summary = await uploadCloudSave(activeToken, folderId, saveState, existing?.fileId);

        const nextList = [
          summary,
          ...cloudSavesRef.current.filter((s) => s.gameId !== summary.gameId),
        ].sort((a, b) => b.timestamp - a.timestamp);
        cloudSavesRef.current = nextList;
        setCloudSaves(nextList);
        return summary;
      } catch (err) {
        handleApiError(err, options.silent);
        return null;
      } finally {
        setSyncing(false);
      }
    },
    [ensureValidAccessToken, ensureFolderId, handleApiError],
  );

  const loadSaveFromCloud = useCallback(
    async (fileId: string): Promise<SaveState | null> => {
      setBusy(true);
      setError(null);
      try {
        const accessToken = await ensureValidAccessToken();
        if (!accessToken) return null;
        return await downloadCloudSave(accessToken, fileId);
      } catch (err) {
        handleApiError(err);
        return null;
      } finally {
        setBusy(false);
      }
    },
    [ensureValidAccessToken, handleApiError],
  );

  const deleteSaveFromCloud = useCallback(
    async (fileId: string): Promise<boolean> => {
      setSyncing(true);
      setError(null);
      try {
        const accessToken = await ensureValidAccessToken();
        if (!accessToken) return false;
        await deleteCloudSave(accessToken, fileId);
        const nextList = cloudSavesRef.current.filter((s) => s.fileId !== fileId);
        cloudSavesRef.current = nextList;
        setCloudSaves(nextList);
        return true;
      } catch (err) {
        handleApiError(err);
        return false;
      } finally {
        setSyncing(false);
      }
    },
    [ensureValidAccessToken, handleApiError],
  );

  const pickAndDownloadCodexFile = useCallback(async (): Promise<DownloadedDriveCodexFile | null> => {
    if (!configured) {
      setError('Google Drive is not configured.');
      return null;
    }

    setBusy(true);
    setError(null);
    try {
      const accessToken = await ensureValidAccessToken();
      if (!accessToken) return null;

      const picked = await pickDriveCodexFile({
        accessToken,
        apiKey: config.apiKey,
        appId: config.appId,
        viewMode: pickerPrefsRef.current.viewMode,
        lastFolderId: pickerPrefsRef.current.lastFolderId,
      });
      if (!picked) return null;

      const downloaded = await downloadDriveCodexFile(accessToken, picked.fileId);
      const folderId = picked.parentId || downloaded.parentId;
      if (folderId && folderId !== pickerPrefsRef.current.lastFolderId) {
        updatePickerPrefs({ ...pickerPrefsRef.current, lastFolderId: folderId });
      }
      return downloaded;
    } catch (err) {
      handleApiError(err);
      return null;
    } finally {
      setBusy(false);
    }
  }, [configured, ensureValidAccessToken, config.apiKey, config.appId, handleApiError, updatePickerPrefs]);

  const listCloudIndexes = useCallback(async (): Promise<CloudIndexSummary[]> => {
    setSyncing(true);
    setError(null);
    try {
      const accessToken = await ensureValidAccessToken();
      if (!accessToken) return [];
      const folderId = await ensureIndexesFolderId(accessToken);
      return await listDriveIndexesApi(accessToken, folderId);
    } catch (err) {
      handleApiError(err);
      return [];
    } finally {
      setSyncing(false);
    }
  }, [ensureValidAccessToken, ensureIndexesFolderId, handleApiError]);

  const uploadCloudIndex = useCallback(
    async (bundle: RagIndexBundle, existingFileId?: string): Promise<CloudIndexSummary | null> => {
      setSyncing(true);
      setError(null);
      try {
        const accessToken = await ensureValidAccessToken();
        if (!accessToken) return null;
        const folderId = await ensureIndexesFolderId(accessToken);
        return await uploadDriveIndexApi(accessToken, folderId, bundle, existingFileId);
      } catch (err) {
        handleApiError(err);
        return null;
      } finally {
        setSyncing(false);
      }
    },
    [ensureValidAccessToken, ensureIndexesFolderId, handleApiError],
  );

  const downloadCloudIndex = useCallback(
    async (fileId: string): Promise<RagIndexBundle | null> => {
      setBusy(true);
      setError(null);
      try {
        const accessToken = await ensureValidAccessToken();
        if (!accessToken) return null;
        return await downloadDriveIndexApi(accessToken, fileId);
      } catch (err) {
        handleApiError(err);
        return null;
      } finally {
        setBusy(false);
      }
    },
    [ensureValidAccessToken, handleApiError],
  );

  const setRuntimeOverride = useCallback(
    (override: Partial<Pick<GDriveConfig, 'clientId' | 'apiKey'>>) => {
      clearSessionState();
      setError(null);
      setRuntimeOverrideState(override);
    },
    [clearSessionState],
  );

  const clearError = useCallback(() => setError(null), []);

  const value = useMemo<GDriveContextValue>(
    () => ({
      config,
      configured,
      connected,
      busy,
      syncing,
      error,
      userProfile,
      cloudSaves,
      pickerPrefs,
      setPickerViewMode,
      clearLastPickerFolder,
      clearError,
      setRuntimeOverride,
      connect,
      disconnect,
      refreshCloudSaves,
      pickAndDownloadPdf,
      pickAndDownloadCodexFile,
      syncSaveToCloud,
      loadSaveFromCloud,
      deleteSaveFromCloud,
      listCloudIndexes,
      uploadCloudIndex,
      downloadCloudIndex,
    }),
    [
      config,
      configured,
      connected,
      busy,
      syncing,
      error,
      userProfile,
      cloudSaves,
      pickerPrefs,
      setPickerViewMode,
      clearLastPickerFolder,
      clearError,
      setRuntimeOverride,
      connect,
      disconnect,
      refreshCloudSaves,
      pickAndDownloadPdf,
      pickAndDownloadCodexFile,
      syncSaveToCloud,
      loadSaveFromCloud,
      deleteSaveFromCloud,
      listCloudIndexes,
      uploadCloudIndex,
      downloadCloudIndex,
    ],
  );

  return <GDriveContext.Provider value={value}>{children}</GDriveContext.Provider>;
}

export function useGDrive(): GDriveContextValue {
  const ctx = useContext(GDriveContext);
  if (!ctx) {
    throw new Error('useGDrive must be used inside GDriveProvider.');
  }
  return ctx;
}
