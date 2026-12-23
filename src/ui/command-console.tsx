import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import type { GameState, ShipSystemName } from '../types';
import type { WardenTurnRetrievalResult } from '../rag/retriever';
import { formatD100, isD100Double, normalizeStatToD100 } from '../core/dice';
import { MAX_STRESS } from '../core/stress';
import { useRag } from './rag-context';

export interface ConsoleMessage {
  type: 'warden' | 'player' | 'system';
  content: string;
  playerName?: string;
  timestamp?: number;
  retrieval?: WardenTurnRetrievalResult;
}

interface CommandConsoleProps {
  game: GameState;
  wardenResponses: ConsoleMessage[];
  isProcessing: boolean;
  showSuggestedOptions?: boolean;
  onToggleSuggestedOptions?: () => void;
  onAction: (action: string) => void;
  onSave: () => void;
  onCloudSync?: () => void;
  driveConfigured?: boolean;
  driveConnected?: boolean;
  driveSyncing?: boolean;
  onExport: () => void;
  onRepair: (system: ShipSystemName) => void;
  onUpdateCrewStress: (crewId: string, delta: number) => void;
  onVoluntaryPanic?: (crewId: string) => string | null;
  onClearCrewCondition?: (crewId: string, condition: string) => void;
  onAddClue?: (clue: string) => void;
  onRemoveClue?: (clue: string) => void;
  onOpenConfig: () => void;
  onOpenCodex: () => void;
  onReturnHome: () => void;
}

export function CommandConsole({
  game,
  wardenResponses,
  isProcessing,
  showSuggestedOptions = false,
  onToggleSuggestedOptions,
  onAction,
  onSave,
  onCloudSync,
  driveConfigured,
  driveConnected,
  driveSyncing,
  onExport,
  onRepair,
  onUpdateCrewStress,
  onVoluntaryPanic,
  onClearCrewCondition,
  onAddClue,
  onRemoveClue,
  onOpenConfig,
  onOpenCodex,
  onReturnHome,
}: CommandConsoleProps) {
  const rag = useRag();
  const [input, setInput] = useState('');
  const [clueDraft, setClueDraft] = useState('');
  const [showDossier, setShowDossier] = useState(true);
  const [expandedSourcesIdx, setExpandedSourcesIdx] = useState<number | null>(null);
  const [saveToast, setSaveToast] = useState(false);
  const [diceLog, setDiceLog] = useState<string | null>(null);
  const [showLogSearch, setShowLogSearch] = useState(false);
  const [logSearchQuery, setLogSearchQuery] = useState('');
  const [logSearchScope, setLogSearchScope] = useState<'all' | 'orders'>('all');
  const [activeSearchMatchIdx, setActiveSearchMatchIdx] = useState(0);
  const [activeTurnMsgIndex, setActiveTurnMsgIndex] = useState<number | null>(null);
  const [hoveredTurnIndex, setHoveredTurnIndex] = useState<number | null>(null);
  const [flashedMsgIndex, setFlashedMsgIndex] = useState<number | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messageStreamRef = useRef<HTMLDivElement>(null);
  const messageNodeRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const searchInputRef = useRef<HTMLInputElement>(null);
  const prevMsgCountRef = useRef<number>(wardenResponses.length);

  // Auto-scroll to bottom only when new messages arrive or processing starts
  useEffect(() => {
    if (wardenResponses.length > prevMsgCountRef.current || isProcessing) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
    prevMsgCountRef.current = wardenResponses.length;
  }, [wardenResponses.length, isProcessing]);

  // Focus search box when opened
  useEffect(() => {
    if (showLogSearch) {
      searchInputRef.current?.focus();
    }
  }, [showLogSearch]);

  // Build navigable Turn Minimap entries (briefing + each player order paired with its Warden reply)
  const turnEntries = useMemo(() => {
    const entries: Array<{
      turnNumber: number;
      isBriefing: boolean;
      msgIndex: number;
      responseIndex?: number;
      orderPreview: string;
      responsePreview?: string;
      hasPanicOrStress: boolean;
    }> = [];

    let turnCounter = 0;
    for (let i = 0; i < wardenResponses.length; i++) {
      const msg = wardenResponses[i];
      if (i === 0 && msg.type === 'warden') {
        entries.push({
          turnNumber: 0,
          isBriefing: true,
          msgIndex: 0,
          orderPreview: 'MISSION BRIEFING',
          responsePreview: msg.content.replace(/\s+/g, ' ').trim().slice(0, 110),
          hasPanicOrStress: false,
        });
        continue;
      }

      if (msg.type === 'player') {
        turnCounter++;
        // Pair with the next warden response before the next player message
        let respIdx: number | undefined;
        let respContent: string | undefined;
        for (let j = i + 1; j < wardenResponses.length; j++) {
          if (wardenResponses[j].type === 'player') break;
          if (wardenResponses[j].type === 'warden') {
            respIdx = j;
            respContent = wardenResponses[j].content;
            break;
          }
        }
        entries.push({
          turnNumber: turnCounter,
          isBriefing: false,
          msgIndex: i,
          responseIndex: respIdx,
          orderPreview: msg.content.replace(/\s+/g, ' ').trim().slice(0, 90),
          responsePreview: respContent?.replace(/\s+/g, ' ').trim().slice(0, 110),
          hasPanicOrStress: Boolean(
            respContent && /STRESS & PANIC RESOLUTION|PANIC CHECK REQUIRED|PANIC!/i.test(respContent),
          ),
        });
      }
    }
    return entries;
  }, [wardenResponses]);

  // Compute matching message indices for the collapsible Log Search bar
  const trimmedSearch = logSearchQuery.trim().toLowerCase();
  const matchingMessageIndices = useMemo(() => {
    if (!trimmedSearch) return [];
    const matches: number[] = [];
    wardenResponses.forEach((msg, idx) => {
      if (logSearchScope === 'orders' && msg.type !== 'player') return;
      if (msg.type === 'system') return;
      if (msg.content.toLowerCase().includes(trimmedSearch)) {
        matches.push(idx);
      }
    });
    return matches;
  }, [wardenResponses, trimmedSearch, logSearchScope]);

  const matchingMsgSet = useMemo(() => new Set(matchingMessageIndices), [matchingMessageIndices]);

  // Reset active match cursor when query or match list changes
  useEffect(() => {
    setActiveSearchMatchIdx(0);
  }, [trimmedSearch, logSearchScope]);

  const scrollToMessage = useCallback((msgIndex: number) => {
    const node = messageNodeRefs.current.get(msgIndex);
    if (!node) return;
    node.scrollIntoView({ behavior: 'smooth', block: 'start' });
    node.focus({ preventScroll: true });
    setActiveTurnMsgIndex(msgIndex);
    setFlashedMsgIndex(msgIndex);
    window.setTimeout(() => {
      setFlashedMsgIndex((curr) => (curr === msgIndex ? null : curr));
    }, 1150);
  }, []);

  // Scrollspy fallback (IntersectionObserver) + aria-current sync for browsers without CSS scroll-target-group
  useEffect(() => {
    const root = messageStreamRef.current;
    if (!root || turnEntries.length === 0) return;

    const observedNodes: Array<{ idx: number; el: HTMLDivElement }> = [];
    for (const entry of turnEntries) {
      const el = messageNodeRefs.current.get(entry.msgIndex);
      if (el) observedNodes.push({ idx: entry.msgIndex, el });
    }
    if (observedNodes.length === 0) return;

    const observer = new IntersectionObserver(
      (ioEntries) => {
        const visible = ioEntries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible.length > 0) {
          const rawIdx = visible[0].target.getAttribute('data-msg-index');
          if (rawIdx !== null) {
            setActiveTurnMsgIndex(Number(rawIdx));
          }
        }
      },
      { root, rootMargin: '-12% 0px -65% 0px', threshold: 0 },
    );

    observedNodes.forEach(({ el }) => observer.observe(el));
    return () => observer.disconnect();
  }, [turnEntries]);

  const jumpToSearchMatch = useCallback(
    (nextPos: number) => {
      if (matchingMessageIndices.length === 0) return;
      const wrapped =
        ((nextPos % matchingMessageIndices.length) + matchingMessageIndices.length) %
        matchingMessageIndices.length;
      setActiveSearchMatchIdx(wrapped);
      scrollToMessage(matchingMessageIndices[wrapped]);
    },
    [matchingMessageIndices, scrollToMessage],
  );

  const renderHighlightedText = (text: string): React.ReactNode => {
    if (!trimmedSearch) return text;
    const lower = text.toLowerCase();
    const parts: React.ReactNode[] = [];
    let cursor = 0;
    let matchIdx = lower.indexOf(trimmedSearch, cursor);
    let keyCounter = 0;

    while (matchIdx !== -1) {
      if (matchIdx > cursor) {
        parts.push(text.slice(cursor, matchIdx));
      }
      parts.push(
        <mark key={keyCounter++} className="mosh-search-mark">
          {text.slice(matchIdx, matchIdx + trimmedSearch.length)}
        </mark>,
      );
      cursor = matchIdx + trimmedSearch.length;
      matchIdx = lower.indexOf(trimmedSearch, cursor);
    }

    if (cursor < text.length) {
      parts.push(text.slice(cursor));
    }
    return parts.length > 0 ? parts : text;
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim() || isProcessing) return;
    onAction(input.trim());
    setInput('');
  };

  // IME-safe Enter to submit; Shift+Enter inserts a newline naturally in the textarea
  const handleOrdersKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (e.nativeEvent.isComposing || e.keyCode === 229) {
        return;
      }
      e.currentTarget.form?.requestSubmit();
    }
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setShowLogSearch(false);
      setLogSearchQuery('');
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      jumpToSearchMatch(activeSearchMatchIdx + (e.shiftKey ? -1 : 1));
    }
  };

  const handleQuickPrompt = (promptText: string) => {
    if (isProcessing) return;
    onAction(promptText);
  };

  const triggerSaveWithFeedback = () => {
    onSave();
    setSaveToast(true);
    setTimeout(() => setSaveToast(false), 2500);
  };

  // Tactical Dice Roller Handlers (Mothership 1e: d100 roll-under, 1d10 damage/tables, 1d20 Panic)
  const rollD100 = (statName?: string, target?: number) => {
    const roll = Math.floor(Math.random() * 100); // 00–99
    const formatted = formatD100(roll);
    const isDouble = isD100Double(roll);
    const critText = isDouble ? ' [DOUBLES -> CRITICAL!]' : '';
    let resultMsg = `DICE // Rolled d100: [ ${formatted} ]${critText}`;
    if (statName && target !== undefined) {
      const success = roll === 0 ? true : roll === 99 ? false : roll < target;
      const label = isDouble
        ? success
          ? 'CRITICAL SUCCESS'
          : 'CRITICAL FAILURE'
        : success
        ? 'SUCCESS'
        : 'FAILURE';
      resultMsg += ` vs ${statName} (${target}) → ${label}`;
    }
    setDiceLog(resultMsg);
    onAction(`[SURVIVOR ROLLED D100]: ${formatted}${critText}`);
  };

  const rollPanic = (crewId: string, crewName: string, stress: number) => {
    if (onVoluntaryPanic) {
      const summary = onVoluntaryPanic(crewId);
      if (summary) setDiceLog(summary);
      return;
    }
    const roll = Math.floor(Math.random() * 20) + 1;
    const panics = roll <= stress;
    const resultMsg = `PANIC CHECK // ${crewName} rolled 1d20: [ ${roll} ] vs Stress (${stress}) → ${
      panics ? 'PANIC!' : 'COMPOSED'
    }`;
    setDiceLog(resultMsg);
    onAction(`[PANIC CHECK]: ${crewName} rolled 1d20: ${roll} vs Stress (${stress}).`);
  };

  const rollD10 = () => {
    const roll = Math.floor(Math.random() * 10) + 1;
    const resultMsg = `DICE // Rolled 1d10: [ ${roll} ]`;
    setDiceLog(resultMsg);
    onAction(`[SURVIVOR ROLLED 1D10]: ${roll}`);
  };

  const activeAct = game.adventure?.acts.find(
    (a) => a.id === game.adventureProgress.currentActId
  ) || game.adventure?.acts[0];

  const selectedScen = game.adventure?.standaloneScenarios?.find(
    (s) => s.id === game.adventure?.selectedScenarioId
  );
  const missionDisplayName = selectedScen
    ? `${game.adventure?.title}: ${selectedScen.title}`
    : (game.adventure?.title || 'DEEP VOID PATROL');

  return (
    <div style={styles.consoleContainer}>
      <div className="hazard-stripe-bar" />

      {/* Top Tactical Command Header */}
      <header style={styles.topBar}>
        <div style={styles.topBarLeft}>
          <div style={styles.brandTag}>
            <span style={{ color: 'var(--mosh-yellow)', fontWeight: 800 }}>MOTHERSHIP</span>
            <span style={{ color: 'var(--text-muted)' }}>// TAC-COM</span>
          </div>

          <div style={styles.missionBadge}>
            <span className="mosh-tag mosh-tag-yellow">MISSION</span>
            <span style={styles.missionTitle}>
              {missionDisplayName}
            </span>
          </div>

          <div style={styles.shipBadge}>
            <span style={{ color: 'var(--text-dim)' }}>VESSEL:</span>
            <span style={{ color: 'var(--mosh-cyan)', fontWeight: 700 }}>
              {game.ship.name}
            </span>
            <span className="mosh-tag mosh-tag-green">
              HULL: {game.ship.hullIntegrity}/10
            </span>
          </div>
        </div>

        <div style={styles.topBarRight}>
          <div style={styles.statusIndicator}>
            <span className="mosh-led-green mosh-led-blink" />
            <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>WARDEN LINK ACTIVE</span>
          </div>

          <button
            onClick={triggerSaveWithFeedback}
            className="mosh-btn mosh-btn-primary"
            style={{ padding: '6px 12px', fontSize: '11px' }}
          >
            {saveToast ? 'SAVED!' : 'QUICK SAVE'}
          </button>

          {driveConfigured && onCloudSync && (
            <button
              onClick={onCloudSync}
              disabled={driveSyncing}
              className={`mosh-btn ${driveConnected ? 'mosh-btn-cyan' : ''}`}
              style={{ padding: '6px 10px', fontSize: '11px' }}
              title={
                driveConnected
                  ? 'Sync expedition telemetry to Google Drive'
                  : 'Connect Google Drive and sync expedition telemetry'
              }
            >
              {driveSyncing ? 'SYNCING...' : driveConnected ? 'GDRIVE ↑' : 'LINK GDRIVE'}
            </button>
          )}

          <button
            onClick={onExport}
            className="mosh-btn"
            style={{ padding: '6px 10px', fontSize: '11px' }}
            title="Export save JSON to clipboard"
          >
            EXPORT
          </button>

          <button
            onClick={onOpenCodex}
            className="mosh-btn mosh-btn-cyan"
            style={{ padding: '6px 10px', fontSize: '11px' }}
            title="Search Mothership Codex & manage RAG library"
          >
            CODEX ({rag.documents.length})
          </button>

          <button
            onClick={() => setShowDossier(!showDossier)}
            className={`mosh-btn ${showDossier ? 'mosh-btn-cyan' : ''}`}
            style={{ padding: '6px 10px', fontSize: '11px' }}
          >
            DOSSIER {showDossier ? '[-]' : '[+]'}
          </button>

          <button
            onClick={onOpenConfig}
            className="mosh-btn"
            style={{ padding: '6px 10px', fontSize: '11px' }}
            title="LLM connection settings"
          >
            CONFIG
          </button>

          <button
            onClick={() => {
              if (window.confirm('Return to Mission HQ? Ensure you have saved your telemetry.')) {
                onReturnHome();
              }
            }}
            className="mosh-btn"
            style={{ padding: '6px 10px', fontSize: '11px', color: 'var(--text-muted)' }}
          >
            HQ
          </button>
        </div>
      </header>

      {/* Main Console Viewport */}
      <div style={styles.mainViewport}>
        {/* Left Column: Tactical Telemetry & Vitals */}
        <aside style={styles.telemetrySidebar}>
          {/* Crew Vitals Section */}
          <div style={styles.panelSection}>
            <div style={styles.panelHeader}>
              <span className="mosh-tag mosh-tag-yellow">ROSTER</span>
              <span style={styles.panelHeaderTitle}>SURVIVOR VITALS ({game.crew.length})</span>
            </div>

            <div style={styles.crewList}>
              {game.crew.map((member) => {
                const isDead = Boolean(
                  member.isDead ||
                    member.health === 0 ||
                    member.conditions?.some((c) => c.toLowerCase() === 'deceased'),
                );
                const isHighStress = member.stress >= 10;
                const isCriticalStress = member.stress >= 15;

                return (
                  <div
                    key={member.id}
                    style={{
                      ...styles.crewCard,
                      opacity: isDead ? 0.58 : 1,
                      borderLeft: isDead
                        ? '3px solid var(--mosh-red)'
                        : isCriticalStress
                        ? '3px solid var(--mosh-red)'
                        : isHighStress
                        ? '3px solid var(--mosh-amber)'
                        : '3px solid var(--border-medium)',
                    }}
                  >
                    <div style={styles.crewCardTop}>
                      <div>
                        <div style={styles.memberName}>{member.name}</div>
                        <div style={styles.memberRole}>{member.role}</div>
                      </div>
                      <span
                        className={`mosh-tag ${
                          isDead
                            ? 'mosh-tag-red'
                            : member.isBreakdown
                            ? 'mosh-tag-red'
                            : isCriticalStress
                            ? 'mosh-tag-red'
                            : isHighStress
                            ? 'mosh-tag-yellow'
                            : 'mosh-tag-muted'
                        }`}
                      >
                        {isDead
                          ? 'KIA // DECEASED'
                          : member.isBreakdown
                          ? `BREAKDOWN (${member.stress}/${MAX_STRESS})`
                          : `STRESS: ${member.stress}/${MAX_STRESS}`}
                      </span>
                    </div>

                    {/* Stress Pip Meter (0-20 Mothership 1e scale) */}
                    <div style={styles.stressMeter}>
                      <div
                        style={{
                          ...styles.stressMeterFill,
                          width: `${Math.min((member.stress / MAX_STRESS) * 100, 100)}%`,
                          backgroundColor:
                            member.stress >= 15
                              ? 'var(--mosh-red)'
                              : member.stress >= 10
                              ? 'var(--mosh-amber)'
                              : 'var(--mosh-green)',
                        }}
                      />
                    </div>

                    {/* Compact Stats (Mothership 1e percentile scale; auto-normalizes legacy 0-3 saves) */}
                    <div style={styles.statsRow}>
                      <span>STR {normalizeStatToD100(member.stats.STRENGTH)}</span>
                      <span>DEX {normalizeStatToD100(member.stats.DEXTERITY)}</span>
                      <span>INT {normalizeStatToD100(member.stats.INTELLIGENCE)}</span>
                      <span>PSY {normalizeStatToD100(member.stats.PSYCH)}</span>
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10px', color: 'var(--text-muted)' }}>
                      <span>HP: {member.health || 14}</span>
                      <span>WOUNDS: {member.wounds || 0}/{member.maxWounds || 2}</span>
                      {member.patch && (
                        <span style={{ color: 'var(--mosh-yellow)', fontSize: '9px' }} title={`Patch: "${member.patch}"`}>
                          [{member.patch.slice(0, 15)}...]
                        </span>
                      )}
                    </div>

                    {member.conditions && member.conditions.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '2px' }}>
                        {member.conditions.map((cond) => (
                          <span
                            key={cond}
                            className="mosh-tag mosh-tag-red"
                            style={{ fontSize: '9px', cursor: onClearCrewCondition ? 'pointer' : 'default' }}
                            title={
                              onClearCrewCondition
                                ? `Active condition: ${cond}. Click to clear.`
                                : `Active condition: ${cond}`
                            }
                            onClick={() => onClearCrewCondition?.(member.id, cond)}
                          >
                            {cond.toUpperCase()} {onClearCrewCondition ? '×' : ''}
                          </span>
                        ))}
                      </div>
                    )}

                    {/* Crew Quick Controls */}
                    <div style={styles.crewControlsRow}>
                      <button
                        onClick={() => onUpdateCrewStress(member.id, 1)}
                        className="mosh-btn"
                        style={{ padding: '2px 6px', fontSize: '10px' }}
                        title="Increase Stress +1"
                      >
                        + STRESS
                      </button>
                      <button
                        onClick={() => onUpdateCrewStress(member.id, -1)}
                        className="mosh-btn"
                        style={{ padding: '2px 6px', fontSize: '10px' }}
                        title="Relieve Stress -1"
                      >
                        - RELIEF
                      </button>
                      <button
                        onClick={() => rollPanic(member.id, member.name, member.stress)}
                        disabled={isProcessing}
                        className="mosh-btn mosh-btn-danger"
                        style={{ padding: '2px 6px', fontSize: '10px', marginLeft: 'auto' }}
                        title="Voluntary 1d20 Panic Check"
                      >
                        PANIC 1d20
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Ship Systems Section */}
          <div style={styles.panelSection}>
            <div style={styles.panelHeader}>
              <span className="mosh-tag mosh-tag-cyan">SYSTEMS</span>
              <span style={styles.panelHeaderTitle}>SHIP INTEGRITY</span>
            </div>

            <div style={styles.systemsGrid}>
              {Object.values(game.ship.systems).map((sys) => (
                <div key={sys.name} style={styles.systemRow}>
                  <div style={styles.systemInfo}>
                    <span style={{ fontSize: '11px', color: 'var(--text-primary)' }}>
                      {sys.name.replace('_', ' ')}
                    </span>
                    <span
                      style={{
                        fontSize: '10px',
                        color: sys.integrity <= 3 ? 'var(--mosh-red)' : 'var(--text-muted)',
                      }}
                    >
                      {sys.integrity}/10
                    </span>
                  </div>

                  <div style={styles.systemBar}>
                    <div
                      style={{
                        ...styles.systemBarFill,
                        width: `${sys.integrity * 10}%`,
                        backgroundColor:
                          sys.integrity <= 3
                            ? 'var(--mosh-red)'
                            : sys.integrity <= 6
                            ? 'var(--mosh-amber)'
                            : 'var(--mosh-cyan)',
                      }}
                    />
                  </div>

                  {!sys.isFunctional && (
                    <button
                      onClick={() => onRepair(sys.name)}
                      className="mosh-btn mosh-btn-primary"
                      style={{ padding: '2px 6px', fontSize: '9px', marginTop: '4px' }}
                    >
                      REPAIR
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* Quick Tactical Dice Roller */}
          <div style={styles.panelSection}>
            <div style={styles.panelHeader}>
              <span className="mosh-tag mosh-tag-yellow">DICE TRAY</span>
              <span style={styles.panelHeaderTitle}>FIELD ROLLER</span>
            </div>

            <div style={styles.diceButtonsRow}>
              <button
                onClick={() => rollD100()}
                className="mosh-btn mosh-btn-primary"
                style={{ flex: 1, padding: '6px', fontSize: '11px' }}
              >
                ROLL d100
              </button>
              <button
                onClick={() => rollD10()}
                className="mosh-btn"
                style={{ flex: 1, padding: '6px', fontSize: '11px' }}
                title="Roll 1d10 for Mothership 1e damage or tables"
              >
                ROLL 1d10
              </button>
            </div>

            {diceLog && (
              <div style={styles.diceResultBanner}>
                {diceLog}
              </div>
            )}
          </div>
        </aside>

        {/* Center Column: The Warden Terminal (Narrative Log) */}
        <section style={styles.terminalCenter}>
          <div style={styles.terminalHeader}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span className="mosh-tag mosh-tag-yellow">TRANSMISSION LOG</span>
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                ENCRYPTED WARDEN FREQUENCY // 842.1 MHz
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <button
                type="button"
                onClick={() => {
                  setShowLogSearch((prev) => {
                    if (prev) setLogSearchQuery('');
                    return !prev;
                  });
                }}
                className={`mosh-btn ${showLogSearch ? 'mosh-btn-cyan' : ''}`}
                style={{ padding: '3px 8px', fontSize: '10px' }}
                title="Search previous orders and Warden responses"
              >
                {showLogSearch ? 'FIND [-]' : 'FIND'}
              </button>

              {onToggleSuggestedOptions && (
                <button
                  type="button"
                  onClick={onToggleSuggestedOptions}
                  className={`mosh-btn ${showSuggestedOptions ? 'mosh-btn-cyan' : ''}`}
                  style={{ padding: '3px 8px', fontSize: '10px' }}
                  title={
                    showSuggestedOptions
                      ? 'Warden "YOUR OPTIONS" prompts are ON (spoiler-filtered). Click to disable for pure player-driven play.'
                      : 'Warden "YOUR OPTIONS" prompts are OFF (player-driven mode). Click to enable suggested options.'
                  }
                >
                  OPTIONS: {showSuggestedOptions ? 'ON' : 'OFF'}
                </button>
              )}

              {isProcessing && (
                <div style={styles.decodingBadge}>
                  <span className="mosh-led-green mosh-led-blink" />
                  <span style={{ fontSize: '11px', color: 'var(--mosh-yellow)' }}>
                    RECEIVING TRANSMISSION...
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Collapsible Log Search Bar */}
          {showLogSearch && (
            <div style={styles.logSearchBar}>
              <label htmlFor="log-search-input" className="sr-only">
                Search previous orders and Warden responses
              </label>
              <input
                ref={searchInputRef}
                id="log-search-input"
                type="search"
                value={logSearchQuery}
                onChange={(e) => setLogSearchQuery(e.target.value)}
                onKeyDown={handleSearchKeyDown}
                placeholder="Search previous orders & responses (Enter: next · Shift+Enter: prev · Esc: close)..."
                style={styles.logSearchInput}
              />
              <button
                type="button"
                onClick={() => setLogSearchScope((s) => (s === 'all' ? 'orders' : 'all'))}
                className={`mosh-btn ${logSearchScope === 'orders' ? 'mosh-btn-cyan' : ''}`}
                style={{ padding: '4px 8px', fontSize: '10px' }}
                title="Toggle between searching all transmissions or only your orders"
              >
                {logSearchScope === 'orders' ? 'ORDERS ONLY' : 'ALL LOGS'}
              </button>
              <span style={{ fontSize: '10px', color: 'var(--text-muted)', minWidth: '72px', textAlign: 'center' }}>
                {!trimmedSearch
                  ? `${turnEntries.filter((t) => !t.isBriefing).length} TURNS`
                  : matchingMessageIndices.length === 0
                  ? '0 MATCHES'
                  : `${Math.min(activeSearchMatchIdx + 1, matchingMessageIndices.length)} / ${matchingMessageIndices.length}`}
              </span>
              <button
                type="button"
                disabled={matchingMessageIndices.length === 0}
                onClick={() => jumpToSearchMatch(activeSearchMatchIdx - 1)}
                className="mosh-btn"
                style={{ padding: '4px 7px', fontSize: '10px' }}
                aria-label="Previous match"
                title="Previous match (Shift+Enter)"
              >
                ▲
              </button>
              <button
                type="button"
                disabled={matchingMessageIndices.length === 0}
                onClick={() => jumpToSearchMatch(activeSearchMatchIdx + 1)}
                className="mosh-btn"
                style={{ padding: '4px 7px', fontSize: '10px' }}
                aria-label="Next match"
                title="Next match (Enter)"
              >
                ▼
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowLogSearch(false);
                  setLogSearchQuery('');
                }}
                className="mosh-btn"
                style={{ padding: '4px 7px', fontSize: '10px' }}
                aria-label="Close search"
                title="Close search (Esc)"
              >
                ×
              </button>
            </div>
          )}

          {/* Message Stream + Floating Right-Side Turn Minimap */}
          <div style={styles.messageStreamWrapper}>
            <div
              ref={messageStreamRef}
              role="region"
              aria-label="Transmission log"
              tabIndex={0}
              style={styles.messageStream}
            >
              {wardenResponses.map((msg, index) => {
                const isFlashed = flashedMsgIndex === index;
                const bindNodeRef = (el: HTMLDivElement | null) => {
                  if (el) messageNodeRefs.current.set(index, el);
                  else messageNodeRefs.current.delete(index);
                };

                if (msg.type === 'warden') {
                  const ragInfo = msg.retrieval;
                  const hasSources = Boolean(ragInfo && ragInfo.allResults.length > 0);
                  const isExpanded = expandedSourcesIdx === index;

                  return (
                    <div
                      key={index}
                      id={`turn-msg-${index}`}
                      data-msg-index={index}
                      tabIndex={-1}
                      ref={bindNodeRef}
                      className={isFlashed ? 'mosh-msg-flash' : undefined}
                      style={styles.wardenBubble}
                    >
                      <div style={styles.messageMeta}>
                        <span className="mosh-tag mosh-tag-yellow">[ WARDEN // TRANSMISSION ]</span>
                        {hasSources && ragInfo && rag.gmMode && (
                          <button
                            type="button"
                            onClick={() => setExpandedSourcesIdx(isExpanded ? null : index)}
                            className="mosh-btn"
                            style={{ padding: '2px 7px', fontSize: '9px', marginLeft: 'auto' }}
                            title="Inspect retrieved RAG chunks grounding this Warden reply (GM Mode)"
                          >
                            RAG: {ragInfo.allResults.length} CHUNKS · {ragInfo.mode.toUpperCase()} · {ragInfo.tookMs}ms {isExpanded ? '[-]' : '[+]'}
                          </button>
                        )}
                      </div>
                      <div style={styles.wardenContent}>
                        {logSearchScope === 'all' ? renderHighlightedText(msg.content) : msg.content}
                      </div>
                      {hasSources && ragInfo && rag.gmMode && isExpanded && (
                        <div style={styles.ragSourcesDrawer}>
                          <div style={{ fontSize: '10px', color: 'var(--mosh-cyan)', fontWeight: 700, marginBottom: '6px' }}>
                            RETRIEVED GM CONTEXT (~{ragInfo.totalTokens} TOKENS · {ragInfo.mode.toUpperCase()})
                          </div>
                          {ragInfo.allResults.map((src) => {
                            const isPinned = ragInfo.pinnedModuleResults?.some(
                              (p) => p.chunk.id === src.chunk.id,
                            );
                            return (
                              <div key={src.chunk.id} style={styles.ragSourceItem}>
                                <div style={{ fontSize: '10px', color: 'var(--mosh-yellow)', fontWeight: 700 }}>
                                  [{isPinned ? 'PINNED · ' : ''}{src.doc.category.toUpperCase()}] {src.doc.title}
                                  {src.chunk.page !== undefined ? ` · p.${src.chunk.page}` : ''}
                                  {src.chunk.heading ? ` · ${src.chunk.heading}` : ''}
                                </div>
                                <div style={{ fontSize: '10px', color: 'var(--text-muted)', marginTop: '2px' }}>
                                  {src.chunk.text.slice(0, 220)}
                                  {src.chunk.text.length > 220 ? '...' : ''}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                }

                if (msg.type === 'player') {
                  return (
                    <div
                      key={index}
                      id={`turn-msg-${index}`}
                      data-msg-index={index}
                      tabIndex={-1}
                      ref={bindNodeRef}
                      className={isFlashed ? 'mosh-msg-flash' : undefined}
                      style={styles.playerBubble}
                    >
                      <div style={styles.messageMeta}>
                        <span className="mosh-tag mosh-tag-cyan">
                          [ SURVIVOR // {msg.playerName || 'SURVIVOR'} ]
                        </span>
                      </div>
                      <div style={styles.playerContent}>
                        {renderHighlightedText(msg.content)}
                      </div>
                    </div>
                  );
                }

                return (
                  <div
                    key={index}
                    id={`turn-msg-${index}`}
                    data-msg-index={index}
                    tabIndex={-1}
                    ref={bindNodeRef}
                    style={styles.systemBubble}
                  >
                    <span className="mosh-tag mosh-tag-muted">[ SYSTEM TELEMETRY ]</span>
                    <div style={{ color: 'var(--mosh-amber)', marginTop: '4px' }}>
                      {msg.content}
                    </div>
                  </div>
                );
              })}

              {isProcessing && (
                <div style={styles.typingIndicator}>
                  <span className="mosh-led-green mosh-led-blink" />
                  <span>The Warden is analyzing the operational environment...</span>
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>

            {/* Floating Vertical Turn Bullets (Quick Jump to Previous Orders & Responses) */}
            {turnEntries.length >= 2 && (
              <>
                <nav
                  aria-label="Quick jump to previous orders and responses"
                  className="mosh-turn-rail"
                  onMouseLeave={() => setHoveredTurnIndex(null)}
                >
                  {turnEntries.map((entry, idx) => {
                    const isCurrent = activeTurnMsgIndex === entry.msgIndex;
                    const isSearchMatch =
                      Boolean(trimmedSearch) &&
                      (matchingMsgSet.has(entry.msgIndex) ||
                        (entry.responseIndex !== undefined && matchingMsgSet.has(entry.responseIndex)));
                    const dotClasses = [
                      'mosh-turn-dot',
                      isCurrent ? 'target-current' : '',
                      isSearchMatch ? 'is-search-match' : '',
                      entry.hasPanicOrStress ? 'is-panic-turn' : '',
                    ]
                      .filter(Boolean)
                      .join(' ');

                    return (
                      <a
                        key={entry.msgIndex}
                        href={`#turn-msg-${entry.msgIndex}`}
                        className={dotClasses}
                        aria-current={isCurrent ? 'true' : undefined}
                        aria-label={
                          entry.isBriefing
                            ? 'Jump to Mission Briefing'
                            : `Jump to Order ${entry.turnNumber}: ${entry.orderPreview}`
                        }
                        onMouseEnter={() => setHoveredTurnIndex(idx)}
                        onFocus={() => setHoveredTurnIndex(idx)}
                        onBlur={() => setHoveredTurnIndex((curr) => (curr === idx ? null : curr))}
                        onClick={(e) => {
                          e.preventDefault();
                          scrollToMessage(entry.msgIndex);
                        }}
                      >
                        <span className="mosh-turn-dot-pip" />
                      </a>
                    );
                  })}
                </nav>

                {/* Hover / Focus Preview Popover beside the Floating Rail */}
                {hoveredTurnIndex !== null && turnEntries[hoveredTurnIndex] && (
                  <div style={styles.turnPreviewCard} role="status" aria-live="polite">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' }}>
                      <span className="mosh-tag mosh-tag-yellow">
                        {turnEntries[hoveredTurnIndex].isBriefing
                          ? 'BRIEFING'
                          : `ORDER #${turnEntries[hoveredTurnIndex].turnNumber}`}
                      </span>
                      {turnEntries[hoveredTurnIndex].hasPanicOrStress && (
                        <span className="mosh-tag mosh-tag-red" style={{ fontSize: '9px' }}>
                          STRESS / PANIC
                        </span>
                      )}
                    </div>
                    {!turnEntries[hoveredTurnIndex].isBriefing && (
                      <div style={{ fontSize: '11px', color: 'var(--mosh-cyan)', fontWeight: 700, marginBottom: '4px' }}>
                        &gt; {turnEntries[hoveredTurnIndex].orderPreview}
                        {turnEntries[hoveredTurnIndex].orderPreview.length >= 90 ? '…' : ''}
                      </div>
                    )}
                    {turnEntries[hoveredTurnIndex].responsePreview && (
                      <div style={{ fontSize: '10px', color: 'var(--text-muted)', lineHeight: 1.4 }}>
                        {turnEntries[hoveredTurnIndex].responsePreview}
                        {turnEntries[hoveredTurnIndex].responsePreview!.length >= 110 ? '…' : ''}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          {/* Quick Tactical Action Chips */}
          <div style={styles.quickChipsBar}>
            <span style={{ fontSize: '10px', color: 'var(--text-dim)', fontWeight: 700 }}>
              TACTICAL ACTIONS:
            </span>
            {[
              'Examine immediate area for threats and clues',
              'Scan for bio-signatures or anomalous motion',
              'Inspect and seal the bulkheads',
              'Ready weapons and take defensive posture',
              'Attempt radio contact with dispatch',
            ].map((prompt, i) => (
              <button
                key={i}
                onClick={() => handleQuickPrompt(prompt)}
                disabled={isProcessing}
                className="mosh-btn"
                style={{ padding: '3px 8px', fontSize: '10px' }}
              >
                {prompt}
              </button>
            ))}
          </div>

          {/* Action Input Form (Enter submits, Shift+Enter inserts newline) */}
          <form onSubmit={handleSubmit} style={styles.inputForm}>
            <div style={styles.inputPrefix}>&gt;</div>
            <label htmlFor="orders-input" className="sr-only">
              Enter orders or action
            </label>
            <textarea
              id="orders-input"
              rows={1}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleOrdersKeyDown}
              placeholder="Enter orders or action (Enter to transmit · Shift+Enter for new line)..."
              disabled={isProcessing}
              className="mosh-orders-textarea"
              style={styles.actionInput}
              autoFocus
            />
            <button
              type="submit"
              disabled={isProcessing || !input.trim()}
              className="mosh-btn mosh-btn-primary"
              style={{ padding: '10px 20px', minWidth: '110px', alignSelf: 'flex-end' }}
            >
              {isProcessing ? 'TRANSMITTING...' : 'TRANSMIT'}
            </button>
          </form>
        </section>

        {/* Right Column: Mission Dossier (Collapsible) */}
        {showDossier && (
          <aside style={styles.dossierSidebar}>
            <div style={styles.panelSection}>
              <div style={styles.panelHeader}>
                <span className="mosh-tag mosh-tag-yellow">DOSSIER</span>
                <span style={styles.panelHeaderTitle}>MISSION BRIEFING</span>
              </div>

              <div style={styles.dossierContent}>
                <h3 style={styles.dossierTitle}>
                  {game.adventure?.title || 'Unknown Sector'}
                </h3>
                <p style={styles.dossierDesc}>
                  {game.adventure?.description || 'No briefing details.'}
                </p>

                {activeAct && (
                  <div style={styles.actBox}>
                    <div style={styles.actBoxHeader}>
                      <span className="mosh-tag mosh-tag-yellow">CURRENT OBJECTIVE</span>
                    </div>
                    <div style={styles.actTitle}>{activeAct.title}</div>
                    <p style={styles.actDesc}>{activeAct.description}</p>
                  </div>
                )}

                {/* Clues Discovered */}
                <div style={styles.cluesBox}>
                  <div style={styles.cluesHeader}>
                    <span>DISCOVERED INTEL / CLUES</span>
                    <span className="mosh-tag mosh-tag-cyan">
                      {game.adventureProgress.discoveredClues.length}
                    </span>
                  </div>

                  {game.adventureProgress.discoveredClues.length === 0 ? (
                    <p style={{ fontSize: '11px', color: 'var(--text-dim)' }}>
                      // No intelligence logged yet. Investigate the environment or log your own intel below.
                    </p>
                  ) : (
                    <ul style={styles.clueList}>
                      {game.adventureProgress.discoveredClues.map((clue, i) => (
                        <li key={i} style={styles.clueItemRow}>
                          <span style={{ flex: 1 }}>{clue}</span>
                          {onRemoveClue && (
                            <button
                              type="button"
                              onClick={() => onRemoveClue(clue)}
                              style={styles.clueRemoveBtn}
                              aria-label={`Remove clue: ${clue}`}
                              title="Remove intel entry"
                            >
                              ×
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}

                  {onAddClue && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!clueDraft.trim()) return;
                        onAddClue(clueDraft.trim());
                        setClueDraft('');
                      }}
                      style={styles.clueForm}
                    >
                      <label htmlFor="manual-clue-input" className="sr-only">
                        Log discovered intel or clue
                      </label>
                      <input
                        id="manual-clue-input"
                        type="text"
                        value={clueDraft}
                        onChange={(e) => setClueDraft(e.target.value)}
                        placeholder="+ Log intel / clue..."
                        style={styles.clueInput}
                      />
                      <button
                        type="submit"
                        disabled={!clueDraft.trim()}
                        className="mosh-btn"
                        style={{ padding: '4px 8px', fontSize: '10px' }}
                      >
                        ADD
                      </button>
                    </form>
                  )}
                </div>

                {/* PDF Module Specs */}
                {game.adventure?.sourceText && (
                  <div style={styles.moduleSpecsBox}>
                    <div style={{ fontSize: '10px', color: 'var(--text-dim)', fontWeight: 700 }}>
                      CONFIDENTIAL WARDEN REFERENCE:
                    </div>
                    <div style={{ fontSize: '11px', color: 'var(--mosh-green)' }}>
                      &bull; Indexed Module Source: {Math.round(game.adventure.sourceText.length / 1024)} KB
                    </div>
                    {game.adventure.source && (
                      <div style={{ fontSize: '10px', color: 'var(--mosh-cyan)', marginTop: '2px' }}>
                        &bull; Provenance: {game.adventure.source.provider === 'gdrive' ? 'Google Drive' : 'Local PDF'} ·{' '}
                        {game.adventure.source.pageCount}p · {game.adventure.source.sha256.slice(0, 10)}
                      </div>
                    )}
                    <div style={{ fontSize: '10px', color: 'var(--text-muted)', marginTop: '4px' }}>
                      The AI Warden references this full module text when narrating rooms, traps, secrets, and monsters.
                    </div>
                  </div>
                )}
              </div>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  consoleContainer: {
    height: '100vh',
    display: 'flex',
    flexDirection: 'column',
    backgroundColor: 'var(--bg-space)',
    color: 'var(--text-primary)',
    overflow: 'hidden',
  },
  topBar: {
    backgroundColor: 'var(--bg-hull)',
    borderBottom: '1px solid var(--border-subtle)',
    padding: '8px 16px',
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: '12px',
  },
  topBarLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: '16px',
    flexWrap: 'wrap',
  },
  brandTag: {
    display: 'flex',
    gap: '6px',
    fontSize: '12px',
    letterSpacing: '0.06em',
  },
  missionBadge: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
  },
  missionTitle: {
    fontSize: '12px',
    fontWeight: 700,
    color: 'var(--text-primary)',
    letterSpacing: '0.04em',
  },
  shipBadge: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    fontSize: '11px',
    backgroundColor: 'var(--bg-inset)',
    padding: '3px 8px',
    border: '1px solid var(--border-subtle)',
  },
  topBarRight: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
  },
  statusIndicator: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    marginRight: '8px',
  },
  mainViewport: {
    flex: 1,
    display: 'flex',
    overflow: 'hidden',
  },
  telemetrySidebar: {
    width: '320px',
    backgroundColor: 'var(--bg-hull)',
    borderRight: '1px solid var(--border-subtle)',
    display: 'flex',
    flexDirection: 'column',
    overflowY: 'auto',
    padding: '12px',
    gap: '12px',
  },
  panelSection: {
    backgroundColor: 'var(--bg-card)',
    border: '1px solid var(--border-subtle)',
    display: 'flex',
    flexDirection: 'column',
  },
  panelHeader: {
    padding: '8px 12px',
    backgroundColor: 'var(--bg-console)',
    borderBottom: '1px solid var(--border-subtle)',
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
  },
  panelHeaderTitle: {
    fontSize: '11px',
    fontWeight: 700,
    letterSpacing: '0.06em',
    color: 'var(--text-muted)',
  },
  crewList: {
    padding: '8px',
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
  },
  crewCard: {
    backgroundColor: 'var(--bg-inset)',
    padding: '8px 10px',
    border: '1px solid var(--border-subtle)',
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  },
  crewCardTop: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
  },
  memberName: {
    fontWeight: 700,
    fontSize: '12px',
  },
  memberRole: {
    fontSize: '10px',
    color: 'var(--text-dim)',
  },
  stressMeter: {
    height: '6px',
    backgroundColor: 'var(--bg-space)',
    border: '1px solid var(--border-subtle)',
    overflow: 'hidden',
  },
  stressMeterFill: {
    height: '100%',
    transition: 'width 0.25s ease',
  },
  statsRow: {
    display: 'flex',
    justifyContent: 'space-between',
    fontSize: '10px',
    color: 'var(--text-muted)',
  },
  crewControlsRow: {
    display: 'flex',
    gap: '4px',
    alignItems: 'center',
    marginTop: '2px',
  },
  systemsGrid: {
    padding: '10px',
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
  },
  systemRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: '3px',
  },
  systemInfo: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  systemBar: {
    height: '4px',
    backgroundColor: 'var(--bg-space)',
    border: '1px solid var(--border-subtle)',
    overflow: 'hidden',
  },
  systemBarFill: {
    height: '100%',
    transition: 'width 0.25s ease',
  },
  diceButtonsRow: {
    padding: '10px',
    display: 'flex',
    gap: '8px',
  },
  diceResultBanner: {
    padding: '8px 10px',
    backgroundColor: 'var(--bg-inset)',
    borderTop: '1px solid var(--border-subtle)',
    fontSize: '11px',
    color: 'var(--mosh-yellow)',
    fontWeight: 600,
  },
  terminalCenter: {
    flex: 1,
    display: 'flex',
    flexDirection: 'column',
    backgroundColor: 'var(--bg-space)',
    overflow: 'hidden',
  },
  terminalHeader: {
    padding: '8px 16px',
    backgroundColor: 'var(--bg-hull)',
    borderBottom: '1px solid var(--border-subtle)',
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  decodingBadge: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
  },
  logSearchBar: {
    padding: '6px 16px',
    backgroundColor: 'var(--bg-console)',
    borderBottom: '1px solid var(--border-medium)',
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
  },
  logSearchInput: {
    flex: 1,
    fontFamily: 'var(--font-mono)',
    fontSize: '12px',
    padding: '5px 10px',
    backgroundColor: 'var(--bg-inset)',
    border: '1px solid var(--border-bright)',
    color: 'var(--text-primary)',
    outline: 'none',
  },
  messageStreamWrapper: {
    position: 'relative',
    flex: 1,
    display: 'flex',
    overflow: 'hidden',
  },
  messageStream: {
    flex: 1,
    padding: '20px 44px 20px 20px',
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
    gap: '16px',
    outline: 'none',
  },
  turnPreviewCard: {
    position: 'absolute',
    top: '50%',
    right: '44px',
    transform: 'translateY(-50%)',
    width: '280px',
    padding: '10px 12px',
    backgroundColor: 'var(--bg-console)',
    border: '1px solid var(--mosh-cyan)',
    borderLeft: '3px solid var(--mosh-yellow)',
    boxShadow: '0 8px 24px rgba(0, 0, 0, 0.75)',
    zIndex: 25,
    pointerEvents: 'none',
  },
  messageMeta: {
    marginBottom: '6px',
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  wardenBubble: {
    backgroundColor: 'var(--bg-hull)',
    border: '1px solid var(--border-medium)',
    borderLeft: '4px solid var(--mosh-yellow)',
    padding: '14px 16px',
    maxWidth: '92%',
    alignSelf: 'flex-start',
    boxShadow: '0 4px 16px rgba(0, 0, 0, 0.4)',
  },
  wardenContent: {
    color: 'var(--text-primary)',
    lineHeight: 1.6,
    whiteSpace: 'pre-wrap',
    fontSize: '13px',
  },
  ragSourcesDrawer: {
    marginTop: '10px',
    padding: '8px 10px',
    backgroundColor: 'var(--bg-inset)',
    border: '1px solid var(--border-subtle)',
    borderLeft: '2px solid var(--mosh-cyan)',
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  },
  ragSourceItem: {
    paddingBottom: '6px',
    borderBottom: '1px solid var(--border-subtle)',
  },
  playerBubble: {
    backgroundColor: 'var(--bg-card)',
    border: '1px solid var(--border-bright)',
    borderLeft: '4px solid var(--mosh-cyan)',
    padding: '12px 16px',
    maxWidth: '85%',
    alignSelf: 'flex-end',
  },
  playerContent: {
    color: 'var(--mosh-cyan)',
    lineHeight: 1.5,
    fontSize: '13px',
    fontWeight: 600,
    whiteSpace: 'pre-wrap',
  },
  systemBubble: {
    padding: '8px 12px',
    backgroundColor: 'var(--bg-inset)',
    border: '1px dashed var(--border-medium)',
    alignSelf: 'center',
    fontSize: '12px',
    maxWidth: '85%',
  },
  typingIndicator: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    color: 'var(--mosh-yellow)',
    fontSize: '12px',
    padding: '8px 12px',
    backgroundColor: 'var(--bg-hull)',
    alignSelf: 'flex-start',
  },
  quickChipsBar: {
    padding: '8px 16px',
    backgroundColor: 'var(--bg-hull)',
    borderTop: '1px solid var(--border-subtle)',
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    overflowX: 'auto',
  },
  inputForm: {
    padding: '12px 16px',
    backgroundColor: 'var(--bg-console)',
    borderTop: '1px solid var(--border-medium)',
    display: 'flex',
    alignItems: 'flex-end',
    gap: '10px',
  },
  inputPrefix: {
    color: 'var(--mosh-yellow)',
    fontFamily: 'var(--font-mono)',
    fontSize: '18px',
    fontWeight: 800,
    paddingBottom: '6px',
  },
  actionInput: {
    flex: 1,
    fontFamily: 'var(--font-mono)',
    fontSize: '13px',
    padding: '10px 14px',
    backgroundColor: 'var(--bg-inset)',
    border: '1px solid var(--border-bright)',
    color: 'var(--text-primary)',
    outline: 'none',
  },
  dossierSidebar: {
    width: '320px',
    backgroundColor: 'var(--bg-hull)',
    borderLeft: '1px solid var(--border-subtle)',
    display: 'flex',
    flexDirection: 'column',
    overflowY: 'auto',
    padding: '12px',
    gap: '12px',
  },
  dossierContent: {
    padding: '14px',
    display: 'flex',
    flexDirection: 'column',
    gap: '14px',
  },
  dossierTitle: {
    fontFamily: 'var(--font-display)',
    fontSize: '15px',
    color: 'var(--text-primary)',
  },
  dossierDesc: {
    fontSize: '12px',
    color: 'var(--text-muted)',
    lineHeight: 1.5,
  },
  actBox: {
    backgroundColor: 'var(--bg-inset)',
    border: '1px solid var(--border-subtle)',
    padding: '10px',
  },
  actBoxHeader: {
    marginBottom: '6px',
  },
  actTitle: {
    fontSize: '12px',
    fontWeight: 700,
    color: 'var(--mosh-yellow)',
    marginBottom: '4px',
  },
  actDesc: {
    fontSize: '11px',
    color: 'var(--text-muted)',
    lineHeight: 1.4,
  },
  cluesBox: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
  },
  cluesHeader: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    fontSize: '11px',
    fontWeight: 700,
    color: 'var(--text-muted)',
  },
  clueList: {
    listStyle: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
  },
  clueItemRow: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '6px',
    fontSize: '11px',
    color: 'var(--mosh-cyan)',
    backgroundColor: 'var(--bg-inset)',
    padding: '6px 8px',
    borderLeft: '2px solid var(--mosh-cyan)',
    lineHeight: 1.4,
  },
  clueRemoveBtn: {
    background: 'none',
    border: 'none',
    color: 'var(--text-dim)',
    cursor: 'pointer',
    fontSize: '12px',
    lineHeight: 1,
    padding: '0 2px',
    flexShrink: 0,
  },
  clueForm: {
    display: 'flex',
    gap: '6px',
    marginTop: '4px',
  },
  clueInput: {
    flex: 1,
    fontFamily: 'var(--font-mono)',
    fontSize: '11px',
    padding: '5px 8px',
    backgroundColor: 'var(--bg-inset)',
    border: '1px solid var(--border-medium)',
    color: 'var(--text-primary)',
    outline: 'none',
  },
  moduleSpecsBox: {
    backgroundColor: 'var(--bg-inset)',
    padding: '10px',
    border: '1px solid var(--border-subtle)',
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
  },
};
