import type { LLMConfig, LLMMessage } from './llm/openai-compatible';
import { generate } from './llm/openai-compatible';
import { buildRagContextMessage, buildSystemPrompt, buildUserMessage } from './prompts';
import type { RagRetriever, WardenTurnRetrievalResult } from '../rag/retriever';
import { buildDocIdFromHash } from '../rag/vector-store';
import type { GameState, PlayerAction, Adventure } from '../types';

// ─── Warden (AI Game Master) ─────────────────────────────────────────────────

export interface WardenRagOptions {
  retriever: RagRetriever;
  activeModuleDocId?: string;
}

export interface ProcessActionResult {
  response: string;
  updatedAction: PlayerAction;
  retrieval?: WardenTurnRetrievalResult;
}

const MAX_HISTORY_TURNS = 12;

export class Warden {
  private config: LLMConfig;
  private rag: WardenRagOptions | null;
  private systemPrompt: string = '';
  /** Clean turn history (user action + assistant reply only; no ephemeral RAG or stale GAME STATE bloat) */
  private turnHistory: LLMMessage[] = [];

  constructor(config: LLMConfig, rag: WardenRagOptions | null = null) {
    this.config = config;
    this.rag = rag;
  }

  /**
   * Update active LLM configuration without resetting conversation history.
   */
  setConfig(config: LLMConfig): void {
    this.config = config;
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
    if (this.rag) {
      const resolvedDocId =
        options?.activeModuleDocId ||
        this.rag.activeModuleDocId ||
        (adventure?.source?.sha256 ? buildDocIdFromHash(adventure.source.sha256) : undefined);
      this.rag = { ...this.rag, activeModuleDocId: resolvedDocId };
    }

    this.systemPrompt = buildSystemPrompt(adventure, {
      ragEnabled: Boolean(this.rag),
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
    return this.turnHistory.length > maxMessages
      ? this.turnHistory.slice(-maxMessages)
      : [...this.turnHistory];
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

    messagesToSend.push({
      role: 'user',
      content: buildUserMessage(action, gameState),
    });

    const response = await generate(this.config, messagesToSend);

    // Store compact turn history only (no duplicate GAME STATE or ephemeral RAG blocks)
    this.turnHistory.push({ role: 'user', content: `[${playerName}]: ${action}` });
    this.turnHistory.push({ role: 'assistant', content: response.content });
    if (this.turnHistory.length > MAX_HISTORY_TURNS * 2) {
      this.turnHistory = this.turnHistory.slice(-(MAX_HISTORY_TURNS * 2));
    }

    const updatedAction: PlayerAction = {
      id: '',
      timestamp: Date.now(),
      playerId,
      playerName,
      action,
      outcome: response.content,
    };

    return { response: response.content, updatedAction, retrieval };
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
