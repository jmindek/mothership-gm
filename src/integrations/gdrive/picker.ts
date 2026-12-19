import { loadExternalScript } from './auth';

const GAPI_SCRIPT_SRC = 'https://apis.google.com/js/api.js';
const PICKER_PREFS_STORAGE_KEY = 'mothership-gdrive-picker-prefs';

export type DrivePickerViewMode = 'list' | 'grid';

export interface GDrivePickerPrefs {
  viewMode: DrivePickerViewMode;
  lastFolderId?: string;
}

export interface PickedDriveFile {
  fileId: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
  parentId?: string;
}

export interface PickDrivePdfOptions {
  accessToken: string;
  apiKey: string;
  appId: string;
  mimeTypes?: string;
  title?: string;
  viewMode?: DrivePickerViewMode;
  lastFolderId?: string;
}

const CODEX_MIME_TYPES = 'application/pdf,text/markdown,text/plain';

export function loadPickerPrefs(): GDrivePickerPrefs {
  try {
    if (typeof localStorage === 'undefined') return { viewMode: 'list' };
    const raw = localStorage.getItem(PICKER_PREFS_STORAGE_KEY);
    if (!raw) return { viewMode: 'list' };
    const parsed = JSON.parse(raw) as Partial<GDrivePickerPrefs>;
    return {
      viewMode: parsed.viewMode === 'grid' ? 'grid' : 'list',
      lastFolderId:
        typeof parsed.lastFolderId === 'string' && parsed.lastFolderId.trim()
          ? parsed.lastFolderId.trim()
          : undefined,
    };
  } catch {
    return { viewMode: 'list' };
  }
}

export function savePickerPrefs(prefs: GDrivePickerPrefs): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(
      PICKER_PREFS_STORAGE_KEY,
      JSON.stringify({
        viewMode: prefs.viewMode === 'grid' ? 'grid' : 'list',
        lastFolderId: prefs.lastFolderId?.trim() || undefined,
      }),
    );
  } catch {
    // Non-fatal storage error
  }
}

let pickerApiLoaded: Promise<void> | null = null;

async function ensurePickerLoaded(): Promise<void> {
  if (pickerApiLoaded) return pickerApiLoaded;

  pickerApiLoaded = (async () => {
    await loadExternalScript(GAPI_SCRIPT_SRC);
    if (!window.gapi || typeof window.gapi.load !== 'function') {
      throw new Error('Google API loader (gapi) failed to initialize.');
    }
    await new Promise<void>((resolve, reject) => {
      window.gapi.load('picker', {
        callback: () => resolve(),
        onerror: () => reject(new Error('Failed to load Google Picker API.')),
        timeout: 15_000,
        ontimeout: () => reject(new Error('Timed out loading Google Picker API.')),
      });
    });
  })().catch((err) => {
    pickerApiLoaded = null;
    throw err;
  });

  return pickerApiLoaded;
}

/**
 * Open Google Picker filtered to PDF files (or custom MIME types for Codex docs).
 * IMPORTANT: Calls setAppId(appId) so files selected under `drive.file` scope
 * become readable by Drive v3 API for this exact GCP project.
 *
 * Persists user's preferred view mode (LIST vs GRID) and opens directly in the
 * last-used folder when available (with a second tab to browse all of My Drive).
 */
export async function pickDrivePdf({
  accessToken,
  apiKey,
  appId,
  mimeTypes = 'application/pdf',
  title = 'SELECT MOTHERSHIP PDF MODULE',
  viewMode,
  lastFolderId,
}: PickDrivePdfOptions): Promise<PickedDriveFile | null> {
  if (!appId) {
    throw new Error('Google Cloud Project Number (App ID) could not be derived from VITE_GOOGLE_CLIENT_ID.');
  }

  await ensurePickerLoaded();

  const pickerNs = window.google?.picker;
  if (!pickerNs) {
    throw new Error('Google Picker namespace unavailable.');
  }

  const savedPrefs = loadPickerPrefs();
  const effectiveMode: DrivePickerViewMode = viewMode ?? savedPrefs.viewMode;
  const effectiveFolderId = lastFolderId !== undefined ? lastFolderId : savedPrefs.lastFolderId;

  return new Promise<PickedDriveFile | null>((resolve, reject) => {
    try {
      const pickerMode =
        effectiveMode === 'grid' && pickerNs.DocsViewMode?.GRID
          ? pickerNs.DocsViewMode.GRID
          : pickerNs.DocsViewMode?.LIST;

      const buildDocsView = (parentFolderId?: string) => {
        const view = new pickerNs.DocsView(pickerNs.ViewId.DOCS)
          .setIncludeFolders(true)
          .setSelectFolderEnabled(false)
          .setMimeTypes(mimeTypes);
        if (pickerMode && typeof view.setMode === 'function') {
          view.setMode(pickerMode);
        }
        if (parentFolderId && typeof view.setParent === 'function') {
          view.setParent(parentFolderId);
        }
        return view;
      };

      const builder = new pickerNs.PickerBuilder()
        .setTitle(title)
        .setAppId(appId)
        .setOAuthToken(accessToken)
        .setDeveloperKey(apiKey)
        .setOrigin(window.location.origin);

      // If we know the last folder, open directly inside it as Tab 1,
      // and include an All Drive tab as Tab 2 so navigation is never boxed in.
      if (effectiveFolderId) {
        builder.addView(buildDocsView(effectiveFolderId));
      }
      builder.addView(buildDocsView(undefined));

      builder.setCallback((data: Record<string, unknown>) => {
        const action = data[pickerNs.Response.ACTION];
        if (action === pickerNs.Action.CANCEL) {
          resolve(null);
          return;
        }
        if (action === pickerNs.Action.PICKED) {
          const docs = data[pickerNs.Response.DOCUMENTS] as Array<Record<string, unknown>> | undefined;
          const doc = docs?.[0];
          if (!doc) {
            resolve(null);
            return;
          }
          const fileId = String(doc[pickerNs.Document.ID] || '');
          const name = String(doc[pickerNs.Document.NAME] || 'document');
          const mimeType = String(doc[pickerNs.Document.MIME_TYPE] || 'application/pdf');
          const rawSize = doc[pickerNs.Document.SIZE_BYTES];
          const sizeBytes = typeof rawSize === 'number' && Number.isFinite(rawSize) ? rawSize : undefined;
          const parentKey = pickerNs.Document?.PARENT_ID || 'parentId';
          const rawParent = doc[parentKey];
          const parentId = typeof rawParent === 'string' && rawParent.trim() ? rawParent.trim() : undefined;

          if (!fileId) {
            reject(new Error('Google Picker returned a file without a valid ID.'));
            return;
          }
          if (parentId) {
            savePickerPrefs({ viewMode: effectiveMode, lastFolderId: parentId });
          }
          resolve({ fileId, name, mimeType, sizeBytes, parentId });
        }
      });

      const picker = builder.build();
      picker.setVisible(true);
    } catch (err) {
      reject(err instanceof Error ? err : new Error('Failed to launch Google Picker.'));
    }
  });
}

/**
 * Open Google Picker for Warden Codex documents (PDF, Markdown, or Plain Text).
 */
export function pickDriveCodexFile(
  options: Omit<PickDrivePdfOptions, 'mimeTypes' | 'title'>,
): Promise<PickedDriveFile | null> {
  return pickDrivePdf({
    ...options,
    mimeTypes: CODEX_MIME_TYPES,
    title: 'SELECT CODEX PDF, MARKDOWN, OR TEXT FILE',
  });
}
