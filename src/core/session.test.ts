import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  createNewGame,
  createSaveState,
  saveGame,
  loadGame,
  upsertSaveState,
  validateSaveState,
} from './session';
import { createShip } from './ship';
import { hasPdfMagicHeader, sha256BufferHex } from '../adventures/pdf-utils';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe('session persistence & pdf-utils', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
  });

  it('validates legitimate SaveState objects and rejects malformed data', () => {
    const game = createNewGame([], createShip('USC Nostromo'));
    const save = createSaveState(game);

    expect(validateSaveState(save)).not.toBeNull();
    expect(validateSaveState(null)).toBeNull();
    expect(validateSaveState({ version: '1.0.0', timestamp: 123 })).toBeNull();
    expect(
      validateSaveState({ version: '1.0.0', timestamp: 123, game: { id: '' } }),
    ).toBeNull();
  });

  it('preserves newer local saves unless forceOverwrite is true', () => {
    const game = createNewGame([], createShip('USC Original'));
    const newerLocal = createSaveState({ ...game, narrativeState: 'newer-local' });
    newerLocal.timestamp = 2000;
    upsertSaveState(newerLocal);

    const olderCloud = createSaveState({ ...game, narrativeState: 'older-cloud' });
    olderCloud.timestamp = 1000;

    const kept = upsertSaveState(olderCloud);
    expect(kept.keptNewerLocal).toBe(true);
    expect(loadGame(game.id)?.narrativeState).toBe('newer-local');

    const forced = upsertSaveState(olderCloud, { forceOverwrite: true });
    expect(forced.saved).toBe(true);
    expect(loadGame(game.id)?.narrativeState).toBe('older-cloud');
  });

  it('handles localStorage QuotaExceededError gracefully without throwing', () => {
    const quotaStorage = createMemoryStorage();
    quotaStorage.setItem = () => {
      const err = new Error('Storage quota exceeded');
      err.name = 'QuotaExceededError';
      throw err;
    };
    vi.stubGlobal('localStorage', quotaStorage);

    const game = createNewGame([], createShip('USC Heavy'));
    expect(saveGame(game)).toBe(false);
  });

  it('detects %PDF- magic header and computes deterministic SHA-256 hex', async () => {
    const valid = new TextEncoder().encode('%PDF-1.7\nbody').buffer;
    const invalid = new TextEncoder().encode('NOT A PDF').buffer;

    expect(hasPdfMagicHeader(valid)).toBe(true);
    expect(hasPdfMagicHeader(invalid)).toBe(false);

    const hashA = await sha256BufferHex(valid);
    const hashB = await sha256BufferHex(valid);
    expect(hashA).toMatch(/^[a-f0-9]{64}$/);
    expect(hashA).toBe(hashB);
  });
});
