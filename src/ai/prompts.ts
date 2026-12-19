import type { GameState, Adventure } from '../types';
import type { RagSearchResult } from '../rag/types';
import type { WardenTurnRetrievalResult } from '../rag/retriever';

// ─── Warden Prompt Templates ─────────────────────────────────────────────────

export interface SystemPromptOptions {
  /** When true, omit raw adventure.sourceText from the system prompt because relevant excerpts are retrieved ephemerally per turn via RAG. */
  ragEnabled?: boolean;
}

const LEGACY_FALLBACK_MAX_CHARS = 24_000;

/**
 * Build the pinned system prompt for the Warden AI.
 */
export function buildSystemPrompt(
  adventure: Adventure | null,
  options: SystemPromptOptions = {},
): string {
  const selectedScen = adventure?.standaloneScenarios?.find(
    (s) => s.id === adventure?.selectedScenarioId,
  );

  const scenarioTarget = selectedScen
    ? `\nACTIVE SCENARIO TARGET: You are specifically running "${selectedScen.title}": ${selectedScen.description}. Confine the operational area and plot to this specific scenario and its encounters.`
    : '';

  const adventureContext = adventure
    ? `You are running the adventure "${adventure.title}": ${adventure.description}
Tone: ${adventure.tone}
Setting: ${adventure.setting}
${scenarioTarget}`
    : 'You are generating a procedural adventure based on player input.';

  // When RAG is active, do NOT stuff the full raw PDF into the system prompt;
  // relevant module + world/rulebook excerpts arrive ephemerally each turn.
  let sourceContext = '';
  if (options.ragEnabled) {
    sourceContext = `\n\nRETRIEVAL-GROUNDED REFERENCE PROTOCOL (GM-ONLY, CONFIDENTIAL):
Relevant excerpts from the active adventure module, Mothership rulebooks, bestiaries, and world lore are supplied dynamically per turn inside [RETRIEVED GM CONTEXT] blocks.
- Ground locations, NPCs, monster stats, hazards, and Mothership rules in those excerpts.
- NEVER quote GM reference blocks verbatim to players, and NEVER reveal secrets, traps, maps, or monster stats the crew has not discovered in-world.
- Distill retrieved facts into atmospheric sci-fi horror narration only.`;
  } else if (adventure?.sourceText) {
    const excerpt =
      adventure.sourceText.length > LEGACY_FALLBACK_MAX_CHARS
        ? `${adventure.sourceText.slice(0, LEGACY_FALLBACK_MAX_CHARS)}\n[...truncated; enable Mission RAG / Codex indexing for full module search...]`
        : adventure.sourceText;
    sourceContext = `\n\nREFERENCE MATERIAL (GM-ONLY, CONFIDENTIAL):\nYou are running the module from this source text. Use it to set scenes, run NPCs and encounters, and respect its plot and locations. NEVER quote this text verbatim to players, NEVER reveal hidden info, secrets, stat blocks, maps, or anything the players have not discovered. Distill it into in-world narration only.\n\n${excerpt}`;
  }

  return `You are the Warden — the AI Game Master for the Mothership RPG, a sci-fi horror tabletop game.

RULES:
- Skill checks: roll 2d6 + stat vs target number (default 8). Roll of 2 = auto critical failure. Roll of 12 = auto critical success.
- Stress checks: when crew takes stress, roll 1d10. If roll <= stress level, they suffer a breakdown (lose 1 stat, gain a compulsion).
- Stats: STRENGTH, DEXTERITY, INTELLIGENCE, PSYCH (0-3).
- Skills: ATHLETICS, COMBAT, ENGINEERING, PILOTING, COMPUTERS, SCIENCE, MEDICINE, NAVIGATION, PERCEPTION, PERSUASION, STEALTH, SURVIVAL.
- Ship systems: LIFE_SUPPORT, NAVIGATION, WEAPONS, SHIELDS, PROPULSION, COMMUNICATIONS, POWER. Each has integrity 0-10.
- When a system reaches 0 integrity, it is non-functional.
- Hull integrity 0 = ship destroyed.

YOUR ROLE:
- Narrate scenes with horror/sci-fi atmosphere
- Run NPCs and enemies
- Resolve player actions using the dice rules above
- Manage ship systems and stress
- Present choices and consequences
- Keep tension high

RESPONSE FORMAT:
When resolving an action, include:
1. Narration (what happens)
2. If a skill check is needed: show the dice roll and result
3. If stress is taken: show the stress check
4. Update game state if needed

${adventureContext}
${sourceContext}

Be creative, be scary, be fair. The crew is counting on you.`;
}

function formatRagExcerpt(item: RagSearchResult): string {
  const pageTag = item.chunk.page !== undefined ? `p.${item.chunk.page}` : 'text';
  const headingTag = item.chunk.heading ? ` | ${item.chunk.heading}` : '';
  const scenTag = item.chunk.scenarioId ? ` | ${item.chunk.scenarioId}` : '';
  return `--- [${item.doc.title} (${item.doc.category.toUpperCase()}) | ${pageTag}${headingTag}${scenTag}] ---\n${item.chunk.text}`;
}

/**
 * Build the ephemeral per-turn GM context message from retrieved RAG chunks.
 * Injected only for the active LLM call — never persisted into conversation history.
 */
export function buildRagContextMessage(retrieval: WardenTurnRetrievalResult): string | null {
  if (retrieval.allResults.length === 0) return null;

  const sections: string[] = [
    '[RETRIEVED GM CONTEXT — CONFIDENTIAL WARDEN EYES ONLY]',
    'Use these retrieved module and world/rulebook excerpts to adjudicate the current player action accurately. Never expose hidden GM information directly.',
  ];

  if (retrieval.moduleResults.length > 0) {
    sections.push(
      '\n## ACTIVE MODULE DETAILS\n' +
        retrieval.moduleResults.map(formatRagExcerpt).join('\n\n'),
    );
  }

  if (retrieval.codexResults.length > 0) {
    sections.push(
      '\n## WORLD, RULES & BESTIARY REFERENCE\n' +
        retrieval.codexResults.map(formatRagExcerpt).join('\n\n'),
    );
  }

  return sections.join('\n');
}

/**
 * Build the user message for a player action.
 */
export function buildUserMessage(
  action: string,
  gameState: GameState,
): string {
  const crewSummary = gameState.crew
    .map(
      (c) =>
        `${c.name} (${c.role}): STR ${c.stats.STRENGTH} DEX ${c.stats.DEXTERITY} INT ${c.stats.INTELLIGENCE} PSY ${c.stats.PSYCH} | Stress: ${c.stress}/10`,
    )
    .join('\n');

  const nonFunctional = Object.values(gameState.ship.systems)
    .filter((s) => !s.isFunctional)
    .map((s) => s.name);

  return `GAME STATE:
Crew:
${crewSummary}

Ship: ${gameState.ship.name}
Hull Integrity: ${gameState.ship.hullIntegrity}/10
Non-functional systems: ${nonFunctional.length > 0 ? nonFunctional.join(', ') : 'None'}

${gameState.adventure ? (() => {
  const act = gameState.adventure.acts.find((a) => a.id === gameState.adventureProgress.currentActId);
  const sceneIndex = act?.scenes.findIndex((s) => s.id === gameState.adventureProgress.currentSceneId) ?? 0;
  return `Adventure Progress: Act ${gameState.adventure.acts.findIndex((a) => a.id === gameState.adventureProgress.currentActId) + 1}, Scene ${sceneIndex + 1}`;
})() : 'No active adventure'}

Player Action: ${action}

Narrate the outcome and resolve any dice rolls.`;
}

/**
 * Build a message for continuing the narrative.
 */
export function buildContinueMessage(gameState: GameState): string {
  return `Continue the narrative. The crew is waiting. Current situation:

${buildUserMessage('Continue the story.', gameState)}`;
}
