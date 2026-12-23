import type { LLMConfig, LLMMessage } from './llm/openai-compatible';
import { generate } from './llm/openai-compatible';
import {
  buildRagContextMessage,
  buildSystemPrompt,
  buildUserMessage,
  stripFailedCheckSpoilers,
  stripLeakedGmMarkers,
  stripSuggestedOptionsSection,
} from './prompts';
import {
  createDeterministicRollContext,
  enforceRollCritGuard,
  formatDeterministicRollDirective,
  type DeterministicRollContext,
} from '../core/dice';
import {
  detectFallbackEventsFromText,
  extractNewCluesFromEvents,
  extractWardenEvents,
  resolveStressAndPanicEvents,
} from '../core/stress-panic-engine';
import type { RagRetriever, WardenTurnRetrievalResult } from '../rag/retriever';
import { buildDocIdFromHash } from '../rag/vector-store';
import type { GameState, PlayerAction, Adventure, CrewMember } from '../types';

// ─── Warden (AI Game Master) ─────────────────────────────────────────────────

export interface WardenRagOptions {
  retriever: RagRetriever;
  activeModuleDocId?: string;
}

export interface WardenBehaviorOptions {
  /** When false (default), suppress "YOUR OPTIONS" menus for player-driven play. */
  showSuggestedOptions: boolean;
}

export interface ProcessActionResult {
  response: string;
  updatedAction: PlayerAction;
  updatedCrew?: CrewMember[];
  stressPanicLogs?: string[];
  discoveredClues?: string[];
  retrieval?: WardenTurnRetrievalResult;
  engineRoll?: DeterministicRollContext;
}

const MAX_HISTORY_TURNS = 12;

export class Warden {
  private config: LLMConfig;
  private rag: WardenRagOptions | null;
  private behavior: WardenBehaviorOptions;
  private activeAdventure: Adventure | null = null;
  private systemPrompt: string = '';
  /** Clean turn history (user action + assistant reply only; no ephemeral RAG or stale GAME STATE bloat) */
  private turnHistory: LLMMessage[] = [];

  constructor(
    config: LLMConfig,
    rag: WardenRagOptions | null = null,
    behavior: Partial<WardenBehaviorOptions> = {},
  ) {
    this.config = config;
    this.rag = rag;
    this.behavior = {
      showSuggestedOptions: Boolean(behavior.showSuggestedOptions),
    };
  }

  /**
   * Update active LLM configuration without resetting conversation history.
   */
  setConfig(config: LLMConfig): void {
    this.config = config;
  }

  /**
   * Update Warden playstyle options (e.g. showSuggestedOptions) live without resetting history.
   */
  setBehaviorOptions(behavior: Partial<WardenBehaviorOptions>): void {
    this.behavior = {
      ...this.behavior,
      ...behavior,
    };
    if (this.systemPrompt) {
      this.systemPrompt = buildSystemPrompt(this.activeAdventure, {
        ragEnabled: Boolean(this.rag),
        showSuggestedOptions: this.behavior.showSuggestedOptions,
      });
    }
  }

  getBehaviorOptions(): WardenBehaviorOptions {
    return { ...this.behavior };
  }

  /**
   * Attach or update the RAG retriever without clearing conversation history.
   */
  setRag(rag: WardenRagOptions | null): void {
    this.rag = rag;
  }

  /**
   * Initialize the Warden with a pinned system prompt.
   * When RAG is attached, raw adventure.sourceText is omitted from the system
   * prompt and retrieved dynamically per turn instead.
   */
  initialize(adventure: Adventure | null, options?: { activeModuleDocId?: string }): void {
    this.activeAdventure = adventure;
    if (this.rag) {
      const resolvedDocId =
        options?.activeModuleDocId ||
        this.rag.activeModuleDocId ||
        (adventure?.source?.sha256 ? buildDocIdFromHash(adventure.source.sha256) : undefined);
      this.rag = { ...this.rag, activeModuleDocId: resolvedDocId };
    }

    this.systemPrompt = buildSystemPrompt(adventure, {
      ragEnabled: Boolean(this.rag),
      showSuggestedOptions: this.behavior.showSuggestedOptions,
    });
    this.turnHistory = [];
  }

  /**
   * Restore recent player/warden turns when resuming a saved expedition.
   */
  restoreHistory(actions: PlayerAction[]): void {
    const recent = actions.slice(-MAX_HISTORY_TURNS);
    const restored: LLMMessage[] = [];
    for (const act of recent) {
      restored.push({
        role: 'user',
        content: `[${act.playerName || 'Commander'}]: ${act.action}`,
      });
      if (act.outcome) {
        restored.push({
          role: 'assistant',
          content: act.outcome,
        });
      }
    }
    this.turnHistory = restored;
  }

  private getWindowedHistory(): LLMMessage[] {
    const maxMessages = MAX_HISTORY_TURNS * 2;
    const slice =
      this.turnHistory.length > maxMessages
        ? this.turnHistory.slice(-maxMessages)
        : [...this.turnHistory];

    // When suggested options are disabled, scrub old "YOUR OPTIONS" blocks from
    // prior assistant turns so the model doesn't imitate them via few-shot drift.
    if (!this.behavior.showSuggestedOptions) {
      return slice.map((m) =>
        m.role === 'assistant'
          ? { ...m, content: stripSuggestedOptionsSection(m.content) }
          : m,
      );
    }
    return slice;
  }

  private getLastWardenNarration(): string | undefined {
    for (let i = this.turnHistory.length - 1; i >= 0; i--) {
      if (this.turnHistory[i].role === 'assistant') {
        return this.turnHistory[i].content;
      }
    }
    return undefined;
  }

  /**
   * Process a player action with ephemeral per-turn RAG context and return the Warden's response.
   */
  async processAction(
    action: string,
    gameState: GameState,
    playerName: string,
    playerId: string,
  ): Promise<ProcessActionResult> {
    let retrieval: WardenTurnRetrievalResult | undefined;
    let ragContextMessage: string | null = null;

    if (this.rag) {
      const moduleDocId =
        this.rag.activeModuleDocId ||
        (gameState.adventure?.source?.sha256
          ? buildDocIdFromHash(gameState.adventure.source.sha256)
          : undefined);

      try {
        retrieval = await this.rag.retriever.retrieveForWardenTurn({
          action,
          gameState,
          recentNarration: this.getLastWardenNarration(),
          activeModuleDocId: moduleDocId,
        });
        ragContextMessage = buildRagContextMessage(retrieval);
      } catch {
        // Never block gameplay if retrieval encounters an unexpected error
      }
    }

    const messagesToSend: LLMMessage[] = [
      { role: 'system', content: this.systemPrompt },
      ...this.getWindowedHistory(),
    ];

    if (ragContextMessage) {
      messagesToSend.push({ role: 'system', content: ragContextMessage });
    }

    // Deterministically roll Mothership 1e d100 in TypeScript unless the player already used the Field Roller
    const isVoluntaryPanicAction = action.startsWith('[VOLUNTARY PANIC CHECK]');
    const isPlayerManualRoll =
      action.startsWith('[SURVIVOR ROLLED') ||
      action.startsWith('[PANIC CHECK]') ||
      isVoluntaryPanicAction;
    let engineRoll: DeterministicRollContext | undefined;
    let allowCritical: boolean;

    if (isPlayerManualRoll) {
      allowCritical = /CRITICAL|DOUBLES/i.test(action);
      if (!allowCritical) {
        messagesToSend.push({
          role: 'system',
          content:
            '[ROLL ADJUDICATION GUARD]: The player roll above is NOT doubles. Do NOT label it a Critical Success or Critical Failure.',
        });
      }
    } else {
      engineRoll = createDeterministicRollContext(gameState.crew);
      allowCritical = engineRoll.isDoubles;
      messagesToSend.push({
        role: 'system',
        content: formatDeterministicRollDirective(engineRoll),
      });
    }

    messagesToSend.push({
      role: 'system',
      content: this.behavior.showSuggestedOptions
        ? '[WARDEN OUTPUT POLICY]: Narrate strictly from the crew\'s limited sensory POV. On a failed check, NEVER mention what was missed, undetected, or lurking unseen. If you include a "YOUR OPTIONS:" list, every option MUST be grounded only in what the crew can currently perceive — ZERO GM-eyes-only secrets.'
        : '[WARDEN OUTPUT POLICY]: Player-driven mode is active. Do NOT include a "YOUR OPTIONS", "OPTIONS", or bulleted/numbered list of suggested actions. Narrate strictly from the crew\'s limited sensory POV — on a failed check, NEVER mention what was missed, undetected, or lurking unseen, and NEVER leak GM-eyes-only secrets.',
    });

    messagesToSend.push({
      role: 'user',
      content: buildUserMessage(action, gameState),
    });

    let response = await generate(this.config, messagesToSend);

    // Reasoning models (e.g. Qwen3.6 with thinking enabled) can occasionally exhaust
    // max_tokens inside reasoning_content, leaving message.content empty. Retry once
    // with a higher token budget and a direct narration directive so players never see
    // a blank transmission.
    if (!response.content.trim()) {
      const retryConfig: LLMConfig = {
        ...this.config,
        maxTokens: Math.max(this.config.maxTokens || 2048, 4096),
      };
      const retryMessages: LLMMessage[] = [
        ...messagesToSend,
        {
          role: 'system',
          content: this.behavior.showSuggestedOptions
            ? 'Respond directly with concise, atmospheric in-world Warden narration (no lengthy internal reasoning). Describe only what the crew perceives without leaking GM-only secrets.'
            : 'Respond directly with concise, atmospheric in-world Warden narration (no lengthy internal reasoning, no "YOUR OPTIONS" list). Describe only what the crew perceives without leaking GM-only secrets.',
        },
      ];
      response = await generate(retryConfig, retryMessages);
    }

    const rawFinalContent =
      response.content.trim() ||
      'Static crackles over the comm channel. From your current vantage point you detect no immediate threats or anomalies—only the cold hum of life support and the silence of the dark beyond.';

    // 1. Extract hidden <!--WARDEN_EVENTS:{...}--> before sanitizers run
    const { cleanText: eventStrippedContent, events: structuredEvents } =
      extractWardenEvents(rawFinalContent);

    // 2. Apply roll crit guard, GM-marker guard, options toggle, and failed-check spoiler guard
    let narratedContent = enforceRollCritGuard(eventStrippedContent, allowCritical);
    narratedContent = stripLeakedGmMarkers(narratedContent);
    if (!this.behavior.showSuggestedOptions) {
      narratedContent = stripSuggestedOptionsSection(narratedContent);
    }
    narratedContent = stripFailedCheckSpoilers(narratedContent);

    // 3. Automatically execute Mothership 1e Stress & Panic rules (structured + deterministic fallback)
    const fallbackEvents = isVoluntaryPanicAction
      ? []
      : detectFallbackEventsFromText(narratedContent, gameState.crew, structuredEvents);
    const effectiveEvents = isVoluntaryPanicAction
      ? structuredEvents.filter((e) => !(e.type === 'panic_trigger' && e.trigger === 'voluntary'))
      : [...structuredEvents, ...fallbackEvents];

    const stressPanicResolution = resolveStressAndPanicEvents(gameState.crew, effectiveEvents);
    const newlyDiscoveredClues = extractNewCluesFromEvents(
      structuredEvents,
      gameState.adventureProgress.discoveredClues,
    );

    let finalContent = stressPanicResolution.hasChanges
      ? `${narratedContent}${stressPanicResolution.formattedBlock}`
      : narratedContent;

    if (newlyDiscoveredClues.length > 0) {
      const intelLines = newlyDiscoveredClues.map((c) => `- **INTEL LOGGED:** ${c}`).join('\n');
      finalContent += stressPanicResolution.hasChanges
        ? `\n${intelLines}`
        : `\n\n---\n**DISCOVERED INTEL**\n${intelLines}`;
    }

    // Store compact turn history only (no duplicate GAME STATE or ephemeral RAG blocks)
    this.turnHistory.push({ role: 'user', content: `[${playerName}]: ${action}` });
    this.turnHistory.push({ role: 'assistant', content: finalContent });
    if (this.turnHistory.length > MAX_HISTORY_TURNS * 2) {
      this.turnHistory = this.turnHistory.slice(-(MAX_HISTORY_TURNS * 2));
    }

    const updatedAction: PlayerAction = {
      id: '',
      timestamp: Date.now(),
      playerId,
      playerName,
      action,
      outcome: finalContent,
    };

    return {
      response: finalContent,
      updatedAction,
      updatedCrew: stressPanicResolution.hasChanges ? stressPanicResolution.updatedCrew : undefined,
      stressPanicLogs: stressPanicResolution.hasChanges ? stressPanicResolution.logs : undefined,
      discoveredClues: newlyDiscoveredClues.length > 0 ? newlyDiscoveredClues : undefined,
      retrieval,
      engineRoll,
    };
  }

  /**
   * Continue the narrative without a new action.
   */
  async continue(gameState: GameState): Promise<string> {
    const result = await this.processAction(
      'Continue the narrative. The crew is waiting.',
      gameState,
      'Crew',
      'system',
    );
    return result.response;
  }

  /**
   * Get stored conversation history (system prompt + windowed turns).
   */
  getHistory(): LLMMessage[] {
    return [{ role: 'system', content: this.systemPrompt }, ...this.turnHistory];
  }

  /**
   * Reset conversation history (keep system prompt).
   */
  reset(): void {
    this.turnHistory = [];
  }
}
