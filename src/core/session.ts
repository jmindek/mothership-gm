import type { GameState, SaveState, PlayerAction } from '../types';

const SAVE_VERSION = '1.0.0';
const STORAGE_KEY = 'mothership-saves';

// ─── Create New Game ─────────────────────────────────────────────────────────

export function createNewGame(
  crew: import('../types').CrewMember[],
  ship: import('../types').Ship,
): GameState {
  return {
    id: generateId(),
    timestamp: Date.now(),
    crew,
    ship,
    adventureProgress: {
      currentActId: '',
      currentSceneId: '',
      completedScenes: [],
      discoveredClues: [],
    },
    narrativeState: '',
    playerActions: [],
  };
}

// ─── Save / Load ─────────────────────────────────────────────────────────────

export function createSaveState(game: GameState): SaveState {
  return {
    version: SAVE_VERSION,
    timestamp: Date.now(),
    game,
  };
}

/**
 * Validate untrusted JSON (clipboard import or Google Drive download) before
 * hydrating into application state.
 */
export function validateSaveState(raw: unknown): SaveState | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<SaveState>;
  if (typeof candidate.version !== 'string' || !candidate.version.trim()) return null;
  if (typeof candidate.timestamp !== 'number' || !Number.isFinite(candidate.timestamp)) return null;

  const game = candidate.game as Partial<GameState> | undefined;
  if (!game || typeof game !== 'object') return null;
  if (typeof game.id !== 'string' || !game.id.trim()) return null;
  if (!Array.isArray(game.crew)) return null;
  if (!game.ship || typeof game.ship !== 'object' || typeof game.ship.name !== 'string') return null;
  if (!game.adventureProgress || typeof game.adventureProgress !== 'object') return null;
  if (!Array.isArray(game.playerActions)) return null;

  return {
    version: candidate.version,
    timestamp: candidate.timestamp,
    game: game as GameState,
  };
}

function persistSavedGames(saves: Record<string, SaveState>): { saved: boolean; quotaExceeded: boolean } {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saves));
    return { saved: true, quotaExceeded: false };
  } catch (err) {
    const isQuota =
      err instanceof Error &&
      (err.name === 'QuotaExceededError' ||
        err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
        err.message.toLowerCase().includes('quota'));
    if (isQuota) {
      console.warn('localStorage quota exceeded while saving expedition telemetry.');
      return { saved: false, quotaExceeded: true };
    }
    throw err;
  }
}

/**
 * Save game state to localStorage. Returns false if localStorage quota was exceeded
 * (caller can still sync to Google Drive).
 */
export function saveGame(game: GameState): boolean {
  const save = createSaveState(game);
  const existing = getSavedGames();
  existing[game.id] = save;
  return persistSavedGames(existing).saved;
}

/**
 * Load raw SaveState (including timestamp/version) from localStorage by game ID.
 */
export function getSaveState(gameId: string): SaveState | null {
  const existing = getSavedGames();
  return existing[gameId] || null;
}

/**
 * Merge a validated SaveState (e.g. downloaded from Google Drive) into localStorage.
 * Preserves a newer local copy unless forceOverwrite is true.
 */
export function upsertSaveState(
  save: SaveState,
  options: { forceOverwrite?: boolean } = {},
): { saved: boolean; quotaExceeded: boolean; keptNewerLocal: boolean } {
  const existing = getSavedGames();
  const current = existing[save.game.id];
  if (!options.forceOverwrite && current && current.timestamp > save.timestamp) {
    return { saved: false, quotaExceeded: false, keptNewerLocal: true };
  }
  existing[save.game.id] = save;
  const result = persistSavedGames(existing);
  return { ...result, keptNewerLocal: false };
}

/**
 * Load game state from localStorage by game ID.
 */
export function loadGame(gameId: string): GameState | null {
  const existing = getSavedGames();
  const save = existing[gameId];
  if (!save) return null;
  return save.game;
}

export interface SavedGameSummary {
  id: string;
  title: string;
  shipName: string;
  adventureTitle: string;
  crewCount: number;
  timestamp: number;
}

/**
 * List all saved games.
 */
export function listSavedGames(): SavedGameSummary[] {
  const existing = getSavedGames();
  return Object.entries(existing)
    .map(([id, save]) => ({
      id,
      title: save.game.adventure?.title || save.game.ship.name,
      shipName: save.game.ship.name,
      adventureTitle: save.game.adventure?.title || 'Unknown Sector',
      crewCount: save.game.crew.length,
      timestamp: save.timestamp,
    }))
    .sort((a, b) => b.timestamp - a.timestamp);
}

/**
 * Delete a saved game.
 */
export function deleteSave(gameId: string): void {
  const existing = getSavedGames();
  delete existing[gameId];
  persistSavedGames(existing);
}

/**
 * Export game state as JSON string (for sharing/backup).
 */
export function exportGame(game: GameState): string {
  return JSON.stringify(createSaveState(game), null, 2);
}

/**
 * Import game state from JSON string.
 */
export function importGame(json: string): GameState | null {
  try {
    const parsed = JSON.parse(json);
    const save = validateSaveState(parsed);
    if (!save) return null;
    if (save.version !== SAVE_VERSION) {
      console.warn(`Save version ${save.version} does not match current ${SAVE_VERSION}`);
    }
    return save.game;
  } catch {
    return null;
  }
}

// ─── Game State Updates ──────────────────────────────────────────────────────

/**
 * Record a player action and update game state.
 */
export function recordAction(
  game: GameState,
  action: Omit<PlayerAction, 'id' | 'timestamp'>,
): GameState {
  const playerAction: PlayerAction = {
    ...action,
    id: generateId(),
    timestamp: Date.now(),
  };

  return {
    ...game,
    playerActions: [...game.playerActions, playerAction],
    timestamp: Date.now(),
  };
}

/**
 * Update crew members in game state.
 */
export function updateCrew(game: GameState, crew: import('../types').CrewMember[]): GameState {
  return {
    ...game,
    crew,
    timestamp: Date.now(),
  };
}

/**
 * Update ship in game state.
 */
export function updateShip(game: GameState, ship: import('../types').Ship): GameState {
  return {
    ...game,
    ship,
    timestamp: Date.now(),
  };
}

/**
 * Update adventure progress.
 */
export function updateAdventureProgress(
  game: GameState,
  progress: Partial<import('../types').AdventureProgress>,
): GameState {
  return {
    ...game,
    adventureProgress: { ...game.adventureProgress, ...progress },
    timestamp: Date.now(),
  };
}

/**
 * Update narrative state (Warden's internal context).
 */
export function updateNarrativeState(game: GameState, narrativeState: string): GameState {
  return {
    ...game,
    narrativeState,
    timestamp: Date.now(),
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function generateId(): string {
  return Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
}

function getSavedGames(): Record<string, SaveState> {
  const data = localStorage.getItem(STORAGE_KEY);
  return data ? JSON.parse(data) : {};
}
