import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  GDriveApiError,
  MAX_PDF_BYTES,
  MAX_SAVE_BYTES,
  downloadDrivePdf,
  ensureSavesFolder,
  listCloudSaves,
  uploadCloudSave,
  downloadCloudSave,
  deleteCloudSave,
} from './drive-api';
import type { SaveState } from '../../types';

function makeValidSave(overrides: Partial<SaveState> = {}): SaveState {
  return {
    version: '1.0.0',
    timestamp: 1700000000000,
    game: {
      id: 'game-abc-123',
      timestamp: 1700000000000,
      crew: [],
      ship: {
        name: 'USC Nostromo',
        hullIntegrity: 10,
        systems: {
          LIFE_SUPPORT: { name: 'LIFE_SUPPORT', integrity: 10, isFunctional: true },
          NAVIGATION: { name: 'NAVIGATION', integrity: 10, isFunctional: true },
          WEAPONS: { name: 'WEAPONS', integrity: 10, isFunctional: true },
          SHIELDS: { name: 'SHIELDS', integrity: 10, isFunctional: true },
          PROPULSION: { name: 'PROPULSION', integrity: 10, isFunctional: true },
          COMMUNICATIONS: { name: 'COMMUNICATIONS', integrity: 10, isFunctional: true },
          POWER: { name: 'POWER', integrity: 10, isFunctional: true },
        },
      },
      adventureProgress: {
        currentActId: 'act-1',
        currentSceneId: 'scene-1',
        completedScenes: [],
        discoveredClues: [],
      },
      narrativeState: '',
      playerActions: [],
    },
    ...overrides,
  };
}

function pdfBytes(content = '%PDF-1.7\n1 0 obj\n<<>>\nendobj'): ArrayBuffer {
  return new TextEncoder().encode(content).buffer;
}

describe('gdrive drive-api client', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('downloadDrivePdf', () => {
    it('downloads and validates a legitimate PDF', async () => {
      const bytes = pdfBytes();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            id: 'file-1',
            name: 'Another_Bug_Hunt.pdf',
            mimeType: 'application/pdf',
            size: String(bytes.byteLength),
            modifiedTime: '2026-12-01T00:00:00Z',
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          arrayBuffer: async () => bytes,
        });
      vi.stubGlobal('fetch', fetchMock);

      const result = await downloadDrivePdf('tok-123', 'file-1');
      expect(result.fileId).toBe('file-1');
      expect(result.fileName).toBe('Another_Bug_Hunt.pdf');
      expect(result.sizeBytes).toBe(bytes.byteLength);
      expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer tok-123');
    });

    it('rejects non-PDF MIME types before downloading', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'file-2',
          name: 'notes.txt',
          mimeType: 'text/plain',
          size: '100',
        }),
      });
      vi.stubGlobal('fetch', fetchMock);

      await expect(downloadDrivePdf('tok', 'file-2')).rejects.toMatchObject({
        name: 'GDriveApiError',
        code: 'INVALID_FILE',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('rejects PDFs exceeding MAX_PDF_BYTES via metadata check', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'file-big',
          name: 'huge.pdf',
          mimeType: 'application/pdf',
          size: String(MAX_PDF_BYTES + 1),
        }),
      });
      vi.stubGlobal('fetch', fetchMock);

      await expect(downloadDrivePdf('tok', 'file-big')).rejects.toMatchObject({
        code: 'SIZE_LIMIT',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('rejects downloaded payloads lacking %PDF- magic bytes', async () => {
      const fakeBytes = new TextEncoder().encode('<html>not a pdf</html>').buffer;
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            id: 'file-bad',
            name: 'spoofed.pdf',
            mimeType: 'application/pdf',
            size: String(fakeBytes.byteLength),
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          arrayBuffer: async () => fakeBytes,
        });
      vi.stubGlobal('fetch', fetchMock);

      await expect(downloadDrivePdf('tok', 'file-bad')).rejects.toMatchObject({
        code: 'INVALID_FILE',
      });
    });

    it('maps HTTP 401 to UNAUTHORIZED GDriveApiError', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce({ ok: false, status: 401 }),
      );

      await expect(downloadDrivePdf('expired-tok', 'file-1')).rejects.toThrow(GDriveApiError);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce({ ok: false, status: 401 }),
      );
      await expect(downloadDrivePdf('expired-tok', 'file-1')).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        status: 401,
      });
    });
  });

  describe('ensureSavesFolder', () => {
    it('reuses existing Mothership GM/saves folders', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, json: async () => ({ files: [{ id: 'root-id' }] }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ files: [{ id: 'saves-id' }] }) });
      vi.stubGlobal('fetch', fetchMock);

      const ids = await ensureSavesFolder('tok');
      expect(ids).toEqual({ rootFolderId: 'root-id', savesFolderId: 'saves-id' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('creates missing Mothership GM and saves folders', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, json: async () => ({ files: [] }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'new-root' }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ files: [] }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'new-saves' }) });
      vi.stubGlobal('fetch', fetchMock);

      const ids = await ensureSavesFolder('tok');
      expect(ids).toEqual({ rootFolderId: 'new-root', savesFolderId: 'new-saves' });
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(fetchMock.mock.calls[1][1].method).toBe('POST');
      expect(fetchMock.mock.calls[3][1].method).toBe('POST');
    });
  });

  describe('cloud save CRUD', () => {
    it('lists cloud saves sorted by newest timestamp', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            files: [
              {
                id: 'f-old',
                name: 'g1.json',
                appProperties: {
                  gameId: 'g1',
                  shipName: 'CSS Older',
                  adventureTitle: 'Dead Planet',
                  crewCount: '4',
                  savedAt: '1000',
                },
              },
              {
                id: 'f-new',
                name: 'g2.json',
                appProperties: {
                  gameId: 'g2',
                  shipName: 'USC Newer',
                  adventureTitle: 'Another Bug Hunt',
                  crewCount: '3',
                  savedAt: '5000',
                },
              },
            ],
          }),
        }),
      );

      const saves = await listCloudSaves('tok', 'saves-folder');
      expect(saves).toHaveLength(2);
      expect(saves[0].gameId).toBe('g2');
      expect(saves[0].crewCount).toBe(3);
      expect(saves[1].gameId).toBe('g1');
    });

    it('creates new multipart upload on POST and falls back from 404 PATCH to POST', async () => {
      const save = makeValidSave();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 404 })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ id: 'recreated-id', modifiedTime: '2026-12-09T00:00:00Z' }),
        });
      vi.stubGlobal('fetch', fetchMock);

      const summary = await uploadCloudSave('tok', 'saves-folder', save, 'stale-file-id');
      expect(summary.fileId).toBe('recreated-id');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0][1].method).toBe('PATCH');
      expect(fetchMock.mock.calls[1][1].method).toBe('POST');
    });

    it('rejects oversized saves before upload', async () => {
      const hugeSave = makeValidSave();
      hugeSave.game.narrativeState = 'x'.repeat(MAX_SAVE_BYTES + 1024);

      await expect(uploadCloudSave('tok', 'saves-folder', hugeSave)).rejects.toMatchObject({
        code: 'SIZE_LIMIT',
      });
    });

    it('downloads and validates save JSON and rejects invalid schemas', async () => {
      const save = makeValidSave();
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'f1', size: '512' }) })
          .mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify(save) }),
      );

      const loaded = await downloadCloudSave('tok', 'f1');
      expect(loaded.game.id).toBe('game-abc-123');

      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'f2', size: '50' }) })
          .mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify({ nope: true }) }),
      );

      await expect(downloadCloudSave('tok', 'f2')).rejects.toMatchObject({
        code: 'INVALID_FILE',
      });
    });

    it('treats 404 as clean deletion in deleteCloudSave', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce({ ok: false, status: 404 }),
      );
      await expect(deleteCloudSave('tok', 'already-gone')).resolves.toBeUndefined();
    });
  });
});
