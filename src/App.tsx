import React, { useState, useCallback, useEffect } from 'react';
import { HomeScreen, type UnifiedSaveEntry } from './ui/home-screen';
import { PdfAdventureUpload } from './ui/pdf-adventure-upload';
import { CommandConsole, type ConsoleMessage } from './ui/command-console';
import { ConfigPanel } from './ui/config';
import { CodexPanel } from './ui/codex-panel';
import { useGDrive } from './ui/gdrive-context';
import { useRag } from './ui/rag-context';
import { createShip } from './core/ship';
import { MAX_STRESS } from './core/stress';
import { resolveStressAndPanicEvents } from './core/stress-panic-engine';
import {
  createNewGame,
  createSaveState,
  saveGame,
  getSaveState,
  upsertSaveState,
  loadGame,
  listSavedGames,
  deleteSave,
  exportGame,
  recordAction,
  updateShip,
} from './core/session';
import { initProgress, discoverClue, removeClue } from './adventures/progress';
import { getFirstScene } from './adventures/loader';
import { Warden } from './ai/warden';
import { DEFAULT_LITELLM_CONFIG, isAvailable, type LLMConfig } from './ai/llm/openai-compatible';
import type { GameState, CrewMember, ShipSystemName, Adventure } from './types';

type AppView = 'home' | 'new-game-pdf' | 'console';

const WARDEN_OPTIONS_PREF_KEY = 'mothership-warden-suggested-options';

function loadSuggestedOptionsPref(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    return localStorage.getItem(WARDEN_OPTIONS_PREF_KEY) === 'true';
  } catch {
    return false;
  }
}

export function App() {
  const gdrive = useGDrive();
  const rag = useRag();
  const [view, setView] = useState<AppView>('home');
  const [game, setGame] = useState<GameState | null>(null);
  const [warden, setWarden] = useState<Warden | null>(null);
  const [config, setConfig] = useState<LLMConfig>(DEFAULT_LITELLM_CONFIG);
  const [showSuggestedOptions, setShowSuggestedOptions] = useState<boolean>(() =>
    loadSuggestedOptionsPref(),
  );
  const [isProcessing, setIsProcessing] = useState(false);
  const [resumingSaveId, setResumingSaveId] = useState<string | null>(null);
  const [showConfigModal, setShowConfigModal] = useState(false);
  const [showCodexModal, setShowCodexModal] = useState(false);
  const [savedGamesList, setSavedGamesList] = useState(listSavedGames());
  const [wardenResponses, setWardenResponses] = useState<ConsoleMessage[]>([]);

  const handleSetSuggestedOptions = useCallback(
    (enabled: boolean) => {
      setShowSuggestedOptions(enabled);
      try {
        localStorage.setItem(WARDEN_OPTIONS_PREF_KEY, String(enabled));
      } catch {
        // Non-fatal
      }
      if (warden) {
        warden.setBehaviorOptions({ showSuggestedOptions: enabled });
      }
    },
    [warden],
  );

  // Refresh saved games whenever returning home or saving
  const refreshSavedGames = useCallback(() => {
    setSavedGamesList(listSavedGames());
  }, []);

  useEffect(() => {
    refreshSavedGames();
  }, [refreshSavedGames, view]);

  // Save locally and fire a non-blocking Google Drive backup when linked
  const persistGame = useCallback(
    (nextGame: GameState) => {
      saveGame(nextGame);
      refreshSavedGames();
      if (gdrive.connected) {
        void gdrive.syncSaveToCloud(createSaveState(nextGame), { silent: true });
      }
    },
    [refreshSavedGames, gdrive],
  );

  // AC 1: Start a new game -> goes to PDF upload
  const handleStartNewGame = useCallback(() => {
    setView('new-game-pdf');
  }, []);

  // AC 2: Continue a game -> loads local or Google Drive save and transitions directly to console
  const handleContinueGame = useCallback(
    async (entry: UnifiedSaveEntry) => {
      let loaded: GameState | null = null;
      const shouldFetchCloud =
        Boolean(entry.cloudFileId) &&
        (!entry.hasLocal ||
          (entry.cloudTimestamp !== undefined &&
            entry.localTimestamp !== undefined &&
            entry.cloudTimestamp > entry.localTimestamp));

      if (shouldFetchCloud && entry.cloudFileId) {
        setResumingSaveId(entry.id);
        try {
          const downloaded = await gdrive.loadSaveFromCloud(entry.cloudFileId);
          if (!downloaded) return;
          upsertSaveState(downloaded, { forceOverwrite: true });
          refreshSavedGames();
          loaded = downloaded.game;
        } finally {
          setResumingSaveId(null);
        }
      } else {
        loaded = loadGame(entry.id);
      }

      if (!loaded) return;

      setGame(loaded);

      // Initialize Warden with RAG retriever + restored recent dialogue turns
      const loadedWarden = new Warden(
        config,
        { retriever: rag.retriever },
        { showSuggestedOptions },
      );
      loadedWarden.initialize(loaded.adventure || null);
      if (loaded.playerActions && loaded.playerActions.length > 0) {
        loadedWarden.restoreHistory(loaded.playerActions);
      }
      setWarden(loadedWarden);

      // Reconstruct conversation history from stored actions
      const history: ConsoleMessage[] = [];

      history.push({
        type: 'warden',
        content: `[EXPEDITION RESUMED // ${loaded.adventure?.title || 'SECTOR LOG'}]\nTelemetry loaded for vessel: ${loaded.ship.name}. Active crew count: ${loaded.crew.length}. Awaiting survivor orders.`,
        timestamp: loaded.timestamp,
      });

      if (loaded.playerActions && loaded.playerActions.length > 0) {
        for (const act of loaded.playerActions) {
          history.push({
            type: 'player',
            content: act.action,
            playerName: act.playerName || 'Player',
            timestamp: act.timestamp,
          });
          if (act.outcome) {
            history.push({
              type: 'warden',
              content: act.outcome,
              timestamp: act.timestamp,
            });
          }
        }
      }

      setWardenResponses(history);
      setView('console');
    },
    [config, gdrive, rag.retriever, refreshSavedGames, showSuggestedOptions],
  );

  // Push a local save up to Google Drive from Home Screen
  const handleSyncSaveToDrive = useCallback(
    async (gameId: string) => {
      const saveState = getSaveState(gameId);
      if (!saveState) return;
      await gdrive.syncSaveToCloud(saveState);
    },
    [gdrive],
  );

  // Delete a saved game from local storage and/or Google Drive
  const handleDeleteGame = useCallback(
    async (entry: UnifiedSaveEntry) => {
      if (entry.hasLocal) {
        deleteSave(entry.id);
        refreshSavedGames();
      }
      if (entry.cloudFileId && gdrive.connected) {
        await gdrive.deleteSaveFromCloud(entry.cloudFileId);
      }
    },
    [refreshSavedGames, gdrive],
  );

  // AC 3 & AC 4: Complete PDF upload and take user to command console
  const handleAdventurePdfComplete = useCallback(
    (adventure: Adventure, shipName: string, crew: CrewMember[]) => {
      const initialShip = createShip(shipName);
      const newGame = createNewGame(crew, initialShip);

      const progress = initProgress(adventure.id);
      const firstScene = getFirstScene(adventure);

      let activeActId = firstScene.actId;
      let activeSceneId = firstScene.sceneId;
      let activeTitle = adventure.acts[0]?.title || 'Phase 1: Infiltration';

      const selectedScenario = adventure.standaloneScenarios?.find(
        (s) => s.id === adventure.selectedScenarioId
      );

      if (selectedScenario) {
        const matchingAct = adventure.acts.find(
          (a) => a.id === `act-${selectedScenario.number}`
        );
        if (matchingAct) {
          activeActId = matchingAct.id;
          activeSceneId = matchingAct.scenes[0]?.id || `scene-${selectedScenario.number}-1`;
          activeTitle = matchingAct.title;
        }
      }

      newGame.adventure = adventure;
      newGame.adventureProgress = {
        ...progress,
        currentActId: activeActId,
        currentSceneId: activeSceneId,
      };

      setGame(newGame);

      // Initialize Warden AI with Mission RAG retriever (module + Codex library)
      const newWarden = new Warden(
        config,
        { retriever: rag.retriever },
        { showSuggestedOptions },
      );
      newWarden.initialize(adventure);
      setWarden(newWarden);

      // Save initial state locally (and to Google Drive if linked)
      persistGame(newGame);

      // Atmospheric welcome transmission
      const scenarioNotice = selectedScenario
        ? `\nACTIVE MISSION: ${selectedScenario.title.toUpperCase()}\nMISSION BRIEFING: ${selectedScenario.description}\n`
        : '';

      const initialBriefing =
        `[MISSION TRANSMISSION INITIALIZED // ${adventure.title.toUpperCase()}]\n\n` +
        `Welcome aboard the ${shipName}. The Warden AI has parsed and synchronized the mission dossier (${Math.round((adventure.sourceText?.length || 0) / 1024)} KB indexed).\n` +
        scenarioNotice +
        `\nCURRENT OBJECTIVE: ${activeTitle}.\n` +
        `All systems operational. The void is cold and silent. Report your tactical actions, survivors.`;

      setWardenResponses([
        {
          type: 'warden',
          content: initialBriefing,
          timestamp: Date.now(),
        },
      ]);

      // AC 4: Taken to the command console
      setView('console');
    },
    [config, persistGame, rag.retriever, showSuggestedOptions]
  );

  // Process player actions inside command console
  const handleAction = useCallback(
    async (action: string, gameOverride?: GameState) => {
      const activeGame = gameOverride || game;
      if (!activeGame || !warden) return;
      setIsProcessing(true);

      // Optimistically append player action
      setWardenResponses((prev) => [
        ...prev,
        { type: 'player', content: action, playerName: 'Commander', timestamp: Date.now() },
      ]);

      try {
        const result = await warden.processAction(action, activeGame, 'Commander', 'player-1');

        let baseGame = result.updatedCrew
          ? { ...activeGame, crew: result.updatedCrew }
          : activeGame;

        if (result.discoveredClues && result.discoveredClues.length > 0) {
          let nextProgress = baseGame.adventureProgress;
          for (const clue of result.discoveredClues) {
            nextProgress = discoverClue(nextProgress, clue);
          }
          baseGame = { ...baseGame, adventureProgress: nextProgress };
        }

        const updatedGame = recordAction(baseGame, {
          playerId: 'player-1',
          playerName: 'Commander',
          action,
          outcome: result.response,
        });

        setGame(updatedGame);
        persistGame(updatedGame);

        setWardenResponses((prev) => [
          ...prev,
          {
            type: 'warden',
            content: result.response,
            timestamp: Date.now(),
            retrieval: result.retrieval,
          },
        ]);
      } catch (error) {
        setWardenResponses((prev) => [
          ...prev,
          {
            type: 'system',
            content: `[WARDEN COMM ERROR]: ${error instanceof Error ? error.message : 'Connection interrupted'}. Ensure local LLM server is reachable via Config.`,
            timestamp: Date.now(),
          },
        ]);
      } finally {
        setIsProcessing(false);
      }
    },
    [game, warden, persistGame]
  );

  // Quick save (local + silent Drive sync if already connected)
  const handleSave = useCallback(() => {
    if (game) {
      persistGame(game);
    }
  }, [game, persistGame]);

  // Explicit Google Drive sync button inside Command Console
  const handleManualCloudSync = useCallback(async () => {
    if (!game) return;
    saveGame(game);
    refreshSavedGames();
    const synced = await gdrive.syncSaveToCloud(createSaveState(game));
    setWardenResponses((prev) => [
      ...prev,
      {
        type: 'system',
        content: synced
          ? `[GDRIVE SYNC COMPLETE]: Expedition telemetry backed up to Mothership GM/saves/${game.id}.json.`
          : '[GDRIVE SYNC FAILED]: Could not sync to Google Drive (open Config for status details). Local save remains intact.',
        timestamp: Date.now(),
      },
    ]);
  }, [game, gdrive, refreshSavedGames]);

  // Export save JSON to clipboard
  const handleExport = useCallback(() => {
    if (game) {
      const json = exportGame(game);
      navigator.clipboard.writeText(json);
      setWardenResponses((prev) => [
        ...prev,
        {
          type: 'system',
          content: '[TELEMETRY COPIED]: Full expedition telemetry exported to clipboard.',
          timestamp: Date.now(),
        },
      ]);
    }
  }, [game]);

  // Ship system repair
  const handleRepair = useCallback(
    (system: ShipSystemName) => {
      if (!game) return;
      const repairedShip = {
        ...game.ship,
        systems: {
          ...game.ship.systems,
          [system]: {
            ...game.ship.systems[system],
            integrity: Math.min(10, game.ship.systems[system].integrity + 3),
            isFunctional: true,
          },
        },
      };
      const updatedGame = updateShip(game, repairedShip);
      setGame(updatedGame);
      persistGame(updatedGame);
      setWardenResponses((prev) => [
        ...prev,
        {
          type: 'system',
          content: `[MAINTENANCE REPORT]: System [${system.replace('_', ' ')}] repaired. Integrity restored to ${repairedShip.systems[system].integrity}/10.`,
          timestamp: Date.now(),
        },
      ]);
    },
    [game, persistGame]
  );

  // Update crew stress manually (+/- buttons)
  const handleUpdateCrewStress = useCallback(
    (crewId: string, delta: number) => {
      if (!game) return;
      const updatedCrew = game.crew.map((member) => {
        if (member.id !== crewId) return member;
        const newStress = Math.max(0, Math.min(MAX_STRESS, member.stress + delta));
        const isBreakdown = newStress >= MAX_STRESS || member.isBreakdown;
        return {
          ...member,
          stress: newStress,
          sanity: Math.max(0, MAX_STRESS - newStress),
          isBreakdown,
        };
      });

      const updatedGame = {
        ...game,
        crew: updatedCrew,
      };
      setGame(updatedGame);
      persistGame(updatedGame);
    },
    [game, persistGame]
  );

  // Trigger a voluntary Mothership 1e Panic Check (with full Panic Table & Android/Multiple-Panic cascades)
  const handleVoluntaryPanic = useCallback(
    (crewId: string): string | null => {
      if (!game || isProcessing) return null;
      const target = game.crew.find((m) => m.id === crewId);
      if (!target) return null;

      const resolution = resolveStressAndPanicEvents(game.crew, [
        {
          type: 'panic_trigger',
          crew: target.name,
          trigger: 'voluntary',
          reason: 'Voluntary Panic Check',
        },
      ]);

      const nextGame: GameState = {
        ...game,
        crew: resolution.updatedCrew,
      };
      setGame(nextGame);
      persistGame(nextGame);

      const summary = resolution.logs.join('\n');
      void handleAction(`[VOLUNTARY PANIC CHECK]\n${summary}`, nextGame);
      return resolution.logs[0]?.replace(/\*\*/g, '').replace(/`/g, '') || null;
    },
    [game, isProcessing, persistGame, handleAction],
  );

  // Clear an active Panic condition (e.g., after Shore Leave or rest)
  const handleClearCrewCondition = useCallback(
    (crewId: string, condition: string) => {
      if (!game) return;
      const updatedCrew = game.crew.map((member) => {
        if (member.id !== crewId) return member;
        return {
          ...member,
          conditions: (member.conditions || []).filter((c) => c !== condition),
        };
      });
      const updatedGame = { ...game, crew: updatedCrew };
      setGame(updatedGame);
      persistGame(updatedGame);
    },
    [game, persistGame],
  );

  // Manually log or remove Discovered Intel / Clues in the Mission Dossier
  const handleAddClue = useCallback(
    (clue: string) => {
      if (!game || !clue.trim()) return;
      const nextProgress = discoverClue(game.adventureProgress, clue);
      if (nextProgress === game.adventureProgress) return;
      const updatedGame = { ...game, adventureProgress: nextProgress };
      setGame(updatedGame);
      persistGame(updatedGame);
    },
    [game, persistGame],
  );

  const handleRemoveClue = useCallback(
    (clue: string) => {
      if (!game) return;
      const nextProgress = removeClue(game.adventureProgress, clue);
      const updatedGame = { ...game, adventureProgress: nextProgress };
      setGame(updatedGame);
      persistGame(updatedGame);
    },
    [game, persistGame],
  );

  // Test LLM connection
  const handleTestLLM = async (testConfig: LLMConfig) => {
    return isAvailable(testConfig);
  };

  return (
    <>
      {/* View 1: Home Screen */}
      {view === 'home' && (
        <HomeScreen
          onStartNewGame={handleStartNewGame}
          onContinueGame={handleContinueGame}
          onSyncSaveToDrive={handleSyncSaveToDrive}
          onDeleteGame={handleDeleteGame}
          onOpenConfig={() => setShowConfigModal(true)}
          onOpenCodex={() => setShowCodexModal(true)}
          savedGames={savedGamesList}
          resumingSaveId={resumingSaveId}
        />
      )}

      {/* View 2: PDF Adventure Upload */}
      {view === 'new-game-pdf' && (
        <PdfAdventureUpload
          onComplete={handleAdventurePdfComplete}
          onCancel={() => setView('home')}
        />
      )}

      {/* View 3: Tactical Command Console */}
      {view === 'console' && game && (
        <CommandConsole
          game={game}
          wardenResponses={wardenResponses}
          isProcessing={isProcessing}
          showSuggestedOptions={showSuggestedOptions}
          onToggleSuggestedOptions={() => handleSetSuggestedOptions(!showSuggestedOptions)}
          onAction={handleAction}
          onSave={handleSave}
          onCloudSync={handleManualCloudSync}
          driveConfigured={gdrive.configured}
          driveConnected={gdrive.connected}
          driveSyncing={gdrive.syncing}
          onExport={handleExport}
          onRepair={handleRepair}
          onUpdateCrewStress={handleUpdateCrewStress}
          onVoluntaryPanic={handleVoluntaryPanic}
          onClearCrewCondition={handleClearCrewCondition}
          onAddClue={handleAddClue}
          onRemoveClue={handleRemoveClue}
          onOpenConfig={() => setShowConfigModal(true)}
          onOpenCodex={() => setShowCodexModal(true)}
          onReturnHome={() => setView('home')}
        />
      )}

      {/* Global Warden Codex / RAG Modal */}
      {showCodexModal && (
        <CodexPanel
          onClose={() => setShowCodexModal(false)}
          onOpenConfig={() => {
            setShowCodexModal(false);
            setShowConfigModal(true);
          }}
        />
      )}

      {/* Global Config Modal */}
      {showConfigModal && (
        <div style={styles.modalBackdrop}>
          <div style={styles.modalCard}>
            <ConfigPanel
              config={config}
              showSuggestedOptions={showSuggestedOptions}
              onChangeSuggestedOptions={handleSetSuggestedOptions}
              onSave={(newCfg) => {
                setConfig(newCfg);
                if (warden) {
                  warden.setConfig(newCfg);
                }
              }}
              onTest={handleTestLLM}
              isAvailable={true}
              onClose={() => setShowConfigModal(false)}
            />
          </div>
        </div>
      )}
    </>
  );
}

const styles: Record<string, React.CSSProperties> = {
  modalBackdrop: {
    position: 'fixed',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0, 0, 0, 0.82)',
    backdropFilter: 'blur(3px)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 950,
    padding: '20px',
  },
  modalCard: {
    maxWidth: '560px',
    width: '100%',
  },
};
