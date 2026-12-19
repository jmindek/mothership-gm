import { describe, it, expect, beforeEach, vi } from 'vitest';
import { loadPickerPrefs, savePickerPrefs } from './picker';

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

describe('gdrive picker preferences persistence', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
  });

  it('defaults to list view with no saved folder', () => {
    expect(loadPickerPrefs()).toEqual({ viewMode: 'list' });
  });

  it('persists view mode (list/grid) and lastFolderId across reloads', () => {
    savePickerPrefs({ viewMode: 'grid', lastFolderId: 'folder-mothership-123' });
    expect(loadPickerPrefs()).toEqual({
      viewMode: 'grid',
      lastFolderId: 'folder-mothership-123',
    });

    savePickerPrefs({ viewMode: 'list', lastFolderId: undefined });
    expect(loadPickerPrefs()).toEqual({
      viewMode: 'list',
      lastFolderId: undefined,
    });
  });
});
