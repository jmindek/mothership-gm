import { hasPdfMagicHeader } from '../../adventures/pdf-utils';
import { validateSaveState } from '../../core/session';
import { validateRagIndexBundle } from '../../rag/vector-store';
import type { RagIndexBundle } from '../../rag/types';
import type { SaveState } from '../../types';

// ─── Google Drive v3 API Client ──────────────────────────────────────────────
// Direct browser-to-Google fetch client scoped to `drive.file`.
// Handles large PDF downloads (up to 100 MB), Codex Markdown/TXT docs,
// campaign save sync in `Mothership GM/saves/`, and RAG index sync in
// `Mothership GM/indexes/`.

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';

export const MAX_PDF_BYTES = 100 * 1024 * 1024; // 100 MB
export const MAX_SAVE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_TEXT_DOC_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_INDEX_BUNDLE_BYTES = 50 * 1024 * 1024; // 50 MB

export const ROOT_FOLDER_NAME = 'Mothership GM';
export const SAVES_FOLDER_NAME = 'saves';
export const INDEXES_FOLDER_NAME = 'indexes';

export type GDriveErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'INVALID_FILE'
  | 'SIZE_LIMIT'
  | 'NETWORK'
  | 'API_ERROR';

export class GDriveApiError extends Error {
  constructor(
    message: string,
    public readonly code: GDriveErrorCode,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'GDriveApiError';
  }
}

export interface DriveUserProfile {
  displayName?: string;
  emailAddress?: string;
}

export interface DownloadedDrivePdf {
  buffer: ArrayBuffer;
  fileId: string;
  fileName: string;
  modifiedTime?: string;
  sizeBytes: number;
  parentId?: string;
}

export interface CloudSaveSummary {
  fileId: string;
  gameId: string;
  title: string;
  shipName: string;
  adventureTitle: string;
  crewCount: number;
  timestamp: number;
  modifiedTime?: string;
}

export interface DriveFolderIds {
  rootFolderId: string;
  savesFolderId: string;
}

function authHeaders(accessToken: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    ...extra,
  };
}

function mapHttpError(status: number, fallbackMessage: string): GDriveApiError {
  if (status === 401) {
    return new GDriveApiError('Google Drive session expired. Please reconnect Google Drive.', 'UNAUTHORIZED', 401);
  }
  if (status === 403) {
    return new GDriveApiError('Access denied by Google Drive. Re-authorize or re-select the file.', 'FORBIDDEN', 403);
  }
  if (status === 404) {
    return new GDriveApiError(
      'File not found in Google Drive (or access was not granted via Google Picker).',
      'NOT_FOUND',
      404,
    );
  }
  return new GDriveApiError(`${fallbackMessage} (HTTP ${status})`, 'API_ERROR', status);
}

async function safeFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new GDriveApiError('Network error communicating with Google Drive.', 'NETWORK');
  }
}

function escapeDriveQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function truncateAppProp(value: string, maxChars = 60): string {
  return value.trim().slice(0, maxChars);
}

function generateMultipartBoundary(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `mosh_gdrive_${hex}`;
}

/**
 * Fetch lightweight account identity using Drive's `about` endpoint
 * (works under `drive.file` without requiring extra profile/email scopes).
 */
export async function getDriveUserProfile(accessToken: string): Promise<DriveUserProfile> {
  const res = await safeFetch(`${DRIVE_API_BASE}/about?fields=user(displayName,emailAddress)`, {
    headers: authHeaders(accessToken),
  });
  if (!res.ok) {
    throw mapHttpError(res.status, 'Failed to fetch Google Drive profile');
  }
  const data = (await res.json()) as { user?: DriveUserProfile };
  return data.user || {};
}

/**
 * Download and validate a user-picked PDF file from Google Drive.
 */
export async function downloadDrivePdf(accessToken: string, fileId: string): Promise<DownloadedDrivePdf> {
  const encodedId = encodeURIComponent(fileId);

  // 1. Inspect metadata first (MIME type + size cap + parent folder ID)
  const metaRes = await safeFetch(
    `${DRIVE_API_BASE}/files/${encodedId}?fields=id,name,mimeType,size,modifiedTime,parents`,
    { headers: authHeaders(accessToken) },
  );
  if (!metaRes.ok) {
    throw mapHttpError(metaRes.status, 'Failed to read PDF metadata from Google Drive');
  }

  const meta = (await metaRes.json()) as {
    id?: string;
    name?: string;
    mimeType?: string;
    size?: string;
    modifiedTime?: string;
    parents?: string[];
  };

  const fileName = meta.name || 'module.pdf';
  const mimeType = (meta.mimeType || '').toLowerCase();
  const isPdfMime =
    mimeType === 'application/pdf' ||
    (mimeType === 'application/octet-stream' && fileName.toLowerCase().endsWith('.pdf'));

  if (!isPdfMime) {
    throw new GDriveApiError(
      `Unsupported Google Drive file type (${meta.mimeType || 'unknown'}). Please select a PDF module.`,
      'INVALID_FILE',
    );
  }

  const declaredSize = meta.size ? Number(meta.size) : 0;
  if (Number.isFinite(declaredSize) && declaredSize > MAX_PDF_BYTES) {
    throw new GDriveApiError(
      `PDF exceeds maximum allowed size of ${Math.round(MAX_PDF_BYTES / (1024 * 1024))} MB.`,
      'SIZE_LIMIT',
    );
  }

  // 2. Download raw bytes directly from Drive API
  const mediaRes = await safeFetch(`${DRIVE_API_BASE}/files/${encodedId}?alt=media`, {
    headers: authHeaders(accessToken),
  });
  if (!mediaRes.ok) {
    throw mapHttpError(mediaRes.status, 'Failed to download PDF from Google Drive');
  }

  const buffer = await mediaRes.arrayBuffer();
  if (buffer.byteLength > MAX_PDF_BYTES) {
    throw new GDriveApiError(
      `Downloaded PDF exceeds maximum allowed size of ${Math.round(MAX_PDF_BYTES / (1024 * 1024))} MB.`,
      'SIZE_LIMIT',
    );
  }

  if (buffer.byteLength === 0 || !hasPdfMagicHeader(buffer)) {
    throw new GDriveApiError('Downloaded file is not a valid PDF (missing %PDF- signature).', 'INVALID_FILE');
  }

  return {
    buffer,
    fileId: meta.id || fileId,
    fileName,
    modifiedTime: meta.modifiedTime,
    sizeBytes: buffer.byteLength,
    parentId: meta.parents?.[0],
  };
}

async function findFolder(accessToken: string, name: string, parentId: string): Promise<string | null> {
  const q = [
    `name = '${escapeDriveQueryLiteral(name)}'`,
    `mimeType = 'application/vnd.google-apps.folder'`,
    `'${escapeDriveQueryLiteral(parentId)}' in parents`,
    'trashed = false',
  ].join(' and ');

  const params = new URLSearchParams({
    q,
    fields: 'files(id,name)',
    pageSize: '1',
    spaces: 'drive',
  });

  const res = await safeFetch(`${DRIVE_API_BASE}/files?${params.toString()}`, {
    headers: authHeaders(accessToken),
  });
  if (!res.ok) {
    throw mapHttpError(res.status, `Failed to search Google Drive folder "${name}"`);
  }
  const data = (await res.json()) as { files?: Array<{ id?: string }> };
  return data.files?.[0]?.id || null;
}

async function createFolder(accessToken: string, name: string, parentId?: string): Promise<string> {
  const body: Record<string, unknown> = {
    name,
    mimeType: 'application/vnd.google-apps.folder',
  };
  if (parentId && parentId !== 'root') {
    body.parents = [parentId];
  }

  const res = await safeFetch(`${DRIVE_API_BASE}/files?fields=id`, {
    method: 'POST',
    headers: authHeaders(accessToken, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw mapHttpError(res.status, `Failed to create Google Drive folder "${name}"`);
  }
  const data = (await res.json()) as { id?: string };
  if (!data.id) {
    throw new GDriveApiError(`Google Drive did not return an ID for folder "${name}".`, 'API_ERROR');
  }
  return data.id;
}

/**
 * Ensure `Mothership GM/saves` exists under the user's Drive (`drive.file` scope).
 */
export async function ensureSavesFolder(accessToken: string): Promise<DriveFolderIds> {
  let rootFolderId = await findFolder(accessToken, ROOT_FOLDER_NAME, 'root');
  if (!rootFolderId) {
    rootFolderId = await createFolder(accessToken, ROOT_FOLDER_NAME);
  }

  let savesFolderId = await findFolder(accessToken, SAVES_FOLDER_NAME, rootFolderId);
  if (!savesFolderId) {
    savesFolderId = await createFolder(accessToken, SAVES_FOLDER_NAME, rootFolderId);
  }

  return { rootFolderId, savesFolderId };
}

/**
 * List campaign save files in `Mothership GM/saves/`.
 */
export async function listCloudSaves(accessToken: string, savesFolderId: string): Promise<CloudSaveSummary[]> {
  const q = [
    `'${escapeDriveQueryLiteral(savesFolderId)}' in parents`,
    `mimeType = 'application/json'`,
    'trashed = false',
  ].join(' and ');

  const params = new URLSearchParams({
    q,
    fields: 'files(id,name,modifiedTime,appProperties)',
    orderBy: 'modifiedTime desc',
    pageSize: '100',
    spaces: 'drive',
  });

  const res = await safeFetch(`${DRIVE_API_BASE}/files?${params.toString()}`, {
    headers: authHeaders(accessToken),
  });
  if (!res.ok) {
    throw mapHttpError(res.status, 'Failed to list saved expeditions in Google Drive');
  }

  const data = (await res.json()) as {
    files?: Array<{
      id?: string;
      name?: string;
      modifiedTime?: string;
      appProperties?: Record<string, string>;
    }>;
  };

  const results: CloudSaveSummary[] = [];
  for (const file of data.files || []) {
    if (!file.id) continue;
    const props = file.appProperties || {};
    const gameId = props.gameId || (file.name || '').replace(/\.json$/i, '');
    if (!gameId) continue;

    const parsedTimestamp = Number(props.savedAt);
    const fallbackTimestamp = file.modifiedTime ? Date.parse(file.modifiedTime) : Date.now();
    const timestamp = Number.isFinite(parsedTimestamp) && parsedTimestamp > 0 ? parsedTimestamp : fallbackTimestamp;
    const crewCount = Number(props.crewCount);

    results.push({
      fileId: file.id,
      gameId,
      title: props.adventureTitle || props.shipName || file.name || 'Cloud Save',
      shipName: props.shipName || 'Unknown Vessel',
      adventureTitle: props.adventureTitle || 'Unknown Sector',
      crewCount: Number.isFinite(crewCount) ? crewCount : 0,
      timestamp,
      modifiedTime: file.modifiedTime,
    });
  }

  return results.sort((a, b) => b.timestamp - a.timestamp);
}

/**
 * Upload (create or update) a SaveState JSON file inside `Mothership GM/saves/`.
 */
export async function uploadCloudSave(
  accessToken: string,
  savesFolderId: string,
  saveState: SaveState,
  existingFileId?: string,
): Promise<CloudSaveSummary> {
  const payloadJson = JSON.stringify(saveState);
  const byteLength = new TextEncoder().encode(payloadJson).byteLength;
  if (byteLength > MAX_SAVE_BYTES) {
    throw new GDriveApiError(
      `Save file exceeds maximum cloud sync size (${Math.round(MAX_SAVE_BYTES / (1024 * 1024))} MB).`,
      'SIZE_LIMIT',
    );
  }

  const appProperties: Record<string, string> = {
    gameId: truncateAppProp(saveState.game.id, 64),
    shipName: truncateAppProp(saveState.game.ship.name || 'Unknown Vessel', 60),
    adventureTitle: truncateAppProp(saveState.game.adventure?.title || 'Unknown Sector', 60),
    crewCount: String(saveState.game.crew.length),
    savedAt: String(saveState.timestamp),
  };

  const safeFilename = `${saveState.game.id.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`;

  const doUpload = async (fileId?: string): Promise<Response> => {
    const metadata: Record<string, unknown> = {
      name: safeFilename,
      mimeType: 'application/json',
      appProperties,
    };
    if (!fileId) {
      metadata.parents = [savesFolderId];
    }

    const boundary = generateMultipartBoundary();
    const body = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify(metadata),
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      payloadJson,
      `--${boundary}--`,
    ].join('\r\n');

    const url = fileId
      ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(fileId)}?uploadType=multipart&fields=id,name,modifiedTime,appProperties`
      : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,modifiedTime,appProperties`;

    return safeFetch(url, {
      method: fileId ? 'PATCH' : 'POST',
      headers: authHeaders(accessToken, {
        'Content-Type': `multipart/related; boundary=${boundary}`,
      }),
      body,
    });
  };

  let res = await doUpload(existingFileId);

  // If the file was deleted externally in Drive, cleanly recreate it
  if (existingFileId && res.status === 404) {
    res = await doUpload(undefined);
  }

  if (!res.ok) {
    throw mapHttpError(res.status, 'Failed to sync save to Google Drive');
  }

  const uploaded = (await res.json()) as {
    id?: string;
    modifiedTime?: string;
  };
  if (!uploaded.id) {
    throw new GDriveApiError('Google Drive did not return a file ID for uploaded save.', 'API_ERROR');
  }

  return {
    fileId: uploaded.id,
    gameId: saveState.game.id,
    title: saveState.game.adventure?.title || saveState.game.ship.name,
    shipName: saveState.game.ship.name,
    adventureTitle: saveState.game.adventure?.title || 'Unknown Sector',
    crewCount: saveState.game.crew.length,
    timestamp: saveState.timestamp,
    modifiedTime: uploaded.modifiedTime,
  };
}

/**
 * Download and validate a SaveState JSON file from Google Drive.
 */
export async function downloadCloudSave(accessToken: string, fileId: string): Promise<SaveState> {
  const encodedId = encodeURIComponent(fileId);

  const metaRes = await safeFetch(`${DRIVE_API_BASE}/files/${encodedId}?fields=id,size`, {
    headers: authHeaders(accessToken),
  });
  if (!metaRes.ok) {
    throw mapHttpError(metaRes.status, 'Failed to read save metadata from Google Drive');
  }
  const meta = (await metaRes.json()) as { size?: string };
  const declaredSize = meta.size ? Number(meta.size) : 0;
  if (Number.isFinite(declaredSize) && declaredSize > MAX_SAVE_BYTES) {
    throw new GDriveApiError(
      `Cloud save exceeds maximum allowed size of ${Math.round(MAX_SAVE_BYTES / (1024 * 1024))} MB.`,
      'SIZE_LIMIT',
    );
  }

  const res = await safeFetch(`${DRIVE_API_BASE}/files/${encodedId}?alt=media`, {
    headers: authHeaders(accessToken),
  });
  if (!res.ok) {
    throw mapHttpError(res.status, 'Failed to download save from Google Drive');
  }

  const text = await res.text();
  if (new TextEncoder().encode(text).byteLength > MAX_SAVE_BYTES) {
    throw new GDriveApiError(
      `Cloud save exceeds maximum allowed size of ${Math.round(MAX_SAVE_BYTES / (1024 * 1024))} MB.`,
      'SIZE_LIMIT',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new GDriveApiError('Cloud save file is corrupted (invalid JSON).', 'INVALID_FILE');
  }

  const valid = validateSaveState(parsed);
  if (!valid) {
    throw new GDriveApiError('Cloud save file failed schema validation.', 'INVALID_FILE');
  }

  return valid;
}

/**
 * Delete a campaign save file from Google Drive.
 */
export async function deleteCloudSave(accessToken: string, fileId: string): Promise<void> {
  const res = await safeFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    headers: authHeaders(accessToken),
  });
  if (!res.ok && res.status !== 404) {
    throw mapHttpError(res.status, 'Failed to delete cloud save from Google Drive');
  }
}

// ─── Codex Multi-Format Download & RAG Index Sync ────────────────────────────

export interface DownloadedDriveCodexFile {
  kind: 'pdf' | 'text';
  fileId: string;
  fileName: string;
  mimeType: string;
  modifiedTime?: string;
  sizeBytes: number;
  parentId?: string;
  buffer?: ArrayBuffer;
  text?: string;
}

export interface CloudIndexSummary {
  fileId: string;
  docId: string;
  sha256: string;
  title: string;
  category: string;
  chunkCount: number;
  embeddingModel?: string;
  modifiedTime?: string;
}

/**
 * Download a PDF, Markdown, or plain-text Codex document picked from Google Drive.
 */
export async function downloadDriveCodexFile(
  accessToken: string,
  fileId: string,
): Promise<DownloadedDriveCodexFile> {
  const encodedId = encodeURIComponent(fileId);
  const metaRes = await safeFetch(
    `${DRIVE_API_BASE}/files/${encodedId}?fields=id,name,mimeType,size,modifiedTime,parents`,
    { headers: authHeaders(accessToken) },
  );
  if (!metaRes.ok) {
    throw mapHttpError(metaRes.status, 'Failed to read Codex file metadata from Google Drive');
  }

  const meta = (await metaRes.json()) as {
    id?: string;
    name?: string;
    mimeType?: string;
    size?: string;
    modifiedTime?: string;
    parents?: string[];
  };

  const fileName = meta.name || 'codex-document';
  const mimeType = (meta.mimeType || '').toLowerCase();
  const lowerName = fileName.toLowerCase();

  const isPdf =
    mimeType === 'application/pdf' ||
    (mimeType === 'application/octet-stream' && lowerName.endsWith('.pdf'));
  if (isPdf) {
    const pdf = await downloadDrivePdf(accessToken, fileId);
    return {
      kind: 'pdf',
      fileId: pdf.fileId,
      fileName: pdf.fileName,
      mimeType: 'application/pdf',
      modifiedTime: pdf.modifiedTime,
      sizeBytes: pdf.sizeBytes,
      parentId: pdf.parentId || meta.parents?.[0],
      buffer: pdf.buffer,
    };
  }

  const isText =
    mimeType === 'text/plain' ||
    mimeType === 'text/markdown' ||
    mimeType === 'text/x-markdown' ||
    lowerName.endsWith('.md') ||
    lowerName.endsWith('.markdown') ||
    lowerName.endsWith('.txt');

  if (!isText) {
    throw new GDriveApiError(
      `Unsupported Codex file type (${meta.mimeType || 'unknown'}). Select a PDF, Markdown (.md), or text (.txt) file.`,
      'INVALID_FILE',
    );
  }

  const declaredSize = meta.size ? Number(meta.size) : 0;
  if (Number.isFinite(declaredSize) && declaredSize > MAX_TEXT_DOC_BYTES) {
    throw new GDriveApiError(
      `Text document exceeds maximum size of ${Math.round(MAX_TEXT_DOC_BYTES / (1024 * 1024))} MB.`,
      'SIZE_LIMIT',
    );
  }

  const mediaRes = await safeFetch(`${DRIVE_API_BASE}/files/${encodedId}?alt=media`, {
    headers: authHeaders(accessToken),
  });
  if (!mediaRes.ok) {
    throw mapHttpError(mediaRes.status, 'Failed to download text document from Google Drive');
  }

  const text = await mediaRes.text();
  const sizeBytes = new TextEncoder().encode(text).byteLength;
  if (sizeBytes > MAX_TEXT_DOC_BYTES) {
    throw new GDriveApiError(
      `Text document exceeds maximum size of ${Math.round(MAX_TEXT_DOC_BYTES / (1024 * 1024))} MB.`,
      'SIZE_LIMIT',
    );
  }

  return {
    kind: 'text',
    fileId: meta.id || fileId,
    fileName,
    mimeType: lowerName.endsWith('.md') ? 'text/markdown' : 'text/plain',
    modifiedTime: meta.modifiedTime,
    sizeBytes,
    parentId: meta.parents?.[0],
    text,
  };
}

/**
 * Ensure `Mothership GM/indexes` exists under the user's Drive (`drive.file` scope).
 */
export async function ensureIndexesFolder(
  accessToken: string,
  knownRootFolderId?: string,
): Promise<{ rootFolderId: string; indexesFolderId: string }> {
  let rootFolderId = knownRootFolderId || (await findFolder(accessToken, ROOT_FOLDER_NAME, 'root'));
  if (!rootFolderId) {
    rootFolderId = await createFolder(accessToken, ROOT_FOLDER_NAME);
  }

  let indexesFolderId = await findFolder(accessToken, INDEXES_FOLDER_NAME, rootFolderId);
  if (!indexesFolderId) {
    indexesFolderId = await createFolder(accessToken, INDEXES_FOLDER_NAME, rootFolderId);
  }

  return { rootFolderId, indexesFolderId };
}

/**
 * List RAG index bundles stored in `Mothership GM/indexes/`.
 */
export async function listCloudIndexes(
  accessToken: string,
  indexesFolderId: string,
): Promise<CloudIndexSummary[]> {
  const q = [
    `'${escapeDriveQueryLiteral(indexesFolderId)}' in parents`,
    `mimeType = 'application/json'`,
    'trashed = false',
  ].join(' and ');

  const params = new URLSearchParams({
    q,
    fields: 'files(id,name,modifiedTime,appProperties)',
    orderBy: 'modifiedTime desc',
    pageSize: '100',
    spaces: 'drive',
  });

  const res = await safeFetch(`${DRIVE_API_BASE}/files?${params.toString()}`, {
    headers: authHeaders(accessToken),
  });
  if (!res.ok) {
    throw mapHttpError(res.status, 'Failed to list Codex indexes in Google Drive');
  }

  const data = (await res.json()) as {
    files?: Array<{
      id?: string;
      name?: string;
      modifiedTime?: string;
      appProperties?: Record<string, string>;
    }>;
  };

  const results: CloudIndexSummary[] = [];
  for (const file of data.files || []) {
    if (!file.id) continue;
    const props = file.appProperties || {};
    if (!props.sha256 || !props.docId) continue;
    results.push({
      fileId: file.id,
      docId: props.docId,
      sha256: props.sha256,
      title: props.title || file.name || 'Codex Index',
      category: props.category || 'module',
      chunkCount: Number(props.chunkCount) || 0,
      embeddingModel: props.embeddingModel || undefined,
      modifiedTime: file.modifiedTime,
    });
  }
  return results;
}

/**
 * Upload (create or update) a portable RagIndexBundle in `Mothership GM/indexes/`.
 */
export async function uploadCloudIndex(
  accessToken: string,
  indexesFolderId: string,
  bundle: RagIndexBundle,
  existingFileId?: string,
): Promise<CloudIndexSummary> {
  const payloadJson = JSON.stringify(bundle);
  const byteLength = new TextEncoder().encode(payloadJson).byteLength;
  if (byteLength > MAX_INDEX_BUNDLE_BYTES) {
    throw new GDriveApiError(
      `Index bundle exceeds maximum sync size (${Math.round(MAX_INDEX_BUNDLE_BYTES / (1024 * 1024))} MB).`,
      'SIZE_LIMIT',
    );
  }

  const appProperties: Record<string, string> = {
    docId: truncateAppProp(bundle.doc.id, 60),
    sha256: truncateAppProp(bundle.doc.sha256, 64),
    title: truncateAppProp(bundle.doc.title, 60),
    category: truncateAppProp(bundle.doc.category, 20),
    chunkCount: String(bundle.doc.chunkCount),
    embeddingModel: truncateAppProp(bundle.doc.embeddingModel || '', 60),
  };

  const filename = `${bundle.doc.sha256.slice(0, 24)}.rag.json`;

  const doUpload = async (fileId?: string): Promise<Response> => {
    const metadata: Record<string, unknown> = {
      name: filename,
      mimeType: 'application/json',
      appProperties,
    };
    if (!fileId) {
      metadata.parents = [indexesFolderId];
    }

    const boundary = generateMultipartBoundary();
    const body = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify(metadata),
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      payloadJson,
      `--${boundary}--`,
    ].join('\r\n');

    const url = fileId
      ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(fileId)}?uploadType=multipart&fields=id,modifiedTime`
      : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,modifiedTime`;

    return safeFetch(url, {
      method: fileId ? 'PATCH' : 'POST',
      headers: authHeaders(accessToken, {
        'Content-Type': `multipart/related; boundary=${boundary}`,
      }),
      body,
    });
  };

  let res = await doUpload(existingFileId);
  if (existingFileId && res.status === 404) {
    res = await doUpload(undefined);
  }
  if (!res.ok) {
    throw mapHttpError(res.status, 'Failed to sync Codex index to Google Drive');
  }

  const uploaded = (await res.json()) as { id?: string; modifiedTime?: string };
  if (!uploaded.id) {
    throw new GDriveApiError('Google Drive did not return an ID for uploaded index.', 'API_ERROR');
  }

  return {
    fileId: uploaded.id,
    docId: bundle.doc.id,
    sha256: bundle.doc.sha256,
    title: bundle.doc.title,
    category: bundle.doc.category,
    chunkCount: bundle.doc.chunkCount,
    embeddingModel: bundle.doc.embeddingModel,
    modifiedTime: uploaded.modifiedTime,
  };
}

/**
 * Download and validate a RagIndexBundle JSON file from Google Drive.
 */
export async function downloadCloudIndex(
  accessToken: string,
  fileId: string,
): Promise<RagIndexBundle> {
  const encodedId = encodeURIComponent(fileId);
  const metaRes = await safeFetch(`${DRIVE_API_BASE}/files/${encodedId}?fields=id,size`, {
    headers: authHeaders(accessToken),
  });
  if (!metaRes.ok) {
    throw mapHttpError(metaRes.status, 'Failed to read Codex index metadata from Google Drive');
  }
  const meta = (await metaRes.json()) as { size?: string };
  const declaredSize = meta.size ? Number(meta.size) : 0;
  if (Number.isFinite(declaredSize) && declaredSize > MAX_INDEX_BUNDLE_BYTES) {
    throw new GDriveApiError(
      `Cloud index exceeds maximum allowed size (${Math.round(MAX_INDEX_BUNDLE_BYTES / (1024 * 1024))} MB).`,
      'SIZE_LIMIT',
    );
  }

  const res = await safeFetch(`${DRIVE_API_BASE}/files/${encodedId}?alt=media`, {
    headers: authHeaders(accessToken),
  });
  if (!res.ok) {
    throw mapHttpError(res.status, 'Failed to download Codex index from Google Drive');
  }

  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new GDriveApiError('Cloud index file is corrupted (invalid JSON).', 'INVALID_FILE');
  }

  const valid = validateRagIndexBundle(parsed);
  if (!valid) {
    throw new GDriveApiError('Cloud index file failed schema validation.', 'INVALID_FILE');
  }

  return valid;
}
