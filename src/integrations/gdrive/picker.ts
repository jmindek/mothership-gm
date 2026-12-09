import { loadExternalScript } from './auth';

const GAPI_SCRIPT_SRC = 'https://apis.google.com/js/api.js';

export interface PickedDriveFile {
  fileId: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
}

export interface PickDrivePdfOptions {
  accessToken: string;
  apiKey: string;
  appId: string;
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
 * Open Google Picker filtered to PDF files.
 * IMPORTANT: Calls setAppId(appId) so files selected under `drive.file` scope
 * become readable by Drive v3 API for this exact GCP project.
 */
export async function pickDrivePdf({
  accessToken,
  apiKey,
  appId,
}: PickDrivePdfOptions): Promise<PickedDriveFile | null> {
  if (!appId) {
    throw new Error('Google Cloud Project Number (App ID) could not be derived from VITE_GOOGLE_CLIENT_ID.');
  }

  await ensurePickerLoaded();

  const pickerNs = window.google?.picker;
  if (!pickerNs) {
    throw new Error('Google Picker namespace unavailable.');
  }

  return new Promise<PickedDriveFile | null>((resolve, reject) => {
    try {
      const docsView = new pickerNs.DocsView(pickerNs.ViewId.DOCS)
        .setIncludeFolders(true)
        .setSelectFolderEnabled(false)
        .setMimeTypes('application/pdf');

      const builder = new pickerNs.PickerBuilder()
        .setTitle('SELECT MOTHERSHIP PDF MODULE')
        .setAppId(appId)
        .setOAuthToken(accessToken)
        .setDeveloperKey(apiKey)
        .setOrigin(window.location.origin)
        .addView(docsView)
        .setCallback((data: Record<string, unknown>) => {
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
            const name = String(doc[pickerNs.Document.NAME] || 'module.pdf');
            const mimeType = String(doc[pickerNs.Document.MIME_TYPE] || 'application/pdf');
            const rawSize = doc[pickerNs.Document.SIZE_BYTES];
            const sizeBytes = typeof rawSize === 'number' && Number.isFinite(rawSize) ? rawSize : undefined;

            if (!fileId) {
              reject(new Error('Google Picker returned a file without a valid ID.'));
              return;
            }
            resolve({ fileId, name, mimeType, sizeBytes });
          }
        });

      const picker = builder.build();
      picker.setVisible(true);
    } catch (err) {
      reject(err instanceof Error ? err : new Error('Failed to launch Google Picker.'));
    }
  });
}
