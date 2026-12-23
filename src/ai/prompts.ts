import type { GameState, Adventure } from '../types';
import type { RagSearchResult } from '../rag/types';
import type { WardenTurnRetrievalResult } from '../rag/retriever';
import { normalizeSkillBonus, normalizeStatToD100 } from '../core/dice';
import { MAX_STRESS } from '../core/stress';

// ─── Warden Prompt Templates ─────────────────────────────────────────────────

export interface SystemPromptOptions {
  /** When true, omit raw adventure.sourceText from the system prompt because relevant excerpts are retrieved ephemerally per turn via RAG. */
  ragEnabled?: boolean;
  /** When true, Warden may append a short spoiler-free "YOUR OPTIONS" list. Defaults to false (player-driven play). */
  showSuggestedOptions?: boolean;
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

  const showOptions = Boolean(options.showSuggestedOptions);

  // When RAG is active, do NOT stuff the full raw PDF into the system prompt;
  // relevant module + world/rulebook excerpts arrive ephemerally each turn.
  let sourceContext = '';
  if (options.ragEnabled) {
    sourceContext = `\n\nRETRIEVAL-GROUNDED REFERENCE PROTOCOL (GM-ONLY, CONFIDENTIAL):
Relevant excerpts from the active adventure module, Mothership rulebooks, bestiaries, and world lore are supplied dynamically per turn inside [RETRIEVED GM CONTEXT] blocks.
- RUN THE MODULE FAITHFULLY: Ground locations, NPCs, monster stats, encounters, clues, hazards, and Mothership rules strictly in those excerpts. When the crew enters a room or inspects an area described in [ACTIVE MODULE DETAILS], you MUST include the exact canon NPCs, creatures, hazards, and clues placed there by the module — NEVER substitute a generic empty room when the module specifies an encounter or occupant.
- ENFORCE GLOBAL & RECURRING MECHANICS: Always honor persistent scenario threats, escalation rules, and triggers in [PINNED SCENARIO OVERVIEW & GLOBAL MECHANICS] (e.g., radio/comms hazards, signal attacks, infection checks, countdown clocks, or environmental triggers). Check conversation history for cumulative triggers (such as repeated radio/comms use) and immediately trigger the module's exact consequence when conditions are met.
- STRICT PLAYER-KNOWLEDGE FIREWALL (ZERO GM SPOILERS & NO DRAMATIC IRONY): Everything in [RETRIEVED GM CONTEXT] is strictly GM EYES ONLY. Narrate ONLY from the crew's limited sensory POV — NEVER use omniscient dramatic irony.
  * NEVER leak undiscovered secrets, hidden threats, behind-closed-doors room contents, monster names/stats, secret NPC motives or infections, un-triggered hazards/mechanics, or GM notes — NOT in narration and NEVER in suggested options.
  * ON FAILED CHECKS (Perception, Computers, Scans, Search, Science, etc.): Describe ONLY what the crew actually perceives (ordinary objects, static, inconclusive readings). NEVER state what they "missed", "failed to notice", "failed to detect", or are "unaware of".
  * BAD (SPOILER — FORBIDDEN): "He identifies the tools and generator, but fails to notice the live power line or the creature hidden in the pit."
  * GOOD (IMMERSIVE): "Sensor static clouds the feed. To his optics, the bay reads as a routine maintenance garage—the APC, a lone marine digging at the floor, tool benches, fuel barrels, a humming generator, and overhead vents. Nothing trips his threat heuristics."
  * Never quote GM blocks verbatim, never echo internal roll-directive instructions, and never mention RAG/context/shields/files out-of-character.
- ALWAYS reply with concrete, atmospheric in-world narration. If the crew searches an area that genuinely has no active threat or hidden trigger in the module, describe what they observe naturally in-world.`;
  } else if (adventure?.sourceText) {
    const excerpt =
      adventure.sourceText.length > LEGACY_FALLBACK_MAX_CHARS
        ? `${adventure.sourceText.slice(0, LEGACY_FALLBACK_MAX_CHARS)}\n[...truncated; enable Mission RAG / Codex indexing for full module search...]`
        : adventure.sourceText;
    sourceContext = `\n\nREFERENCE MATERIAL (GM-ONLY, CONFIDENTIAL):\nYou are running the module from this source text. Use it to set scenes, run NPCs and encounters, and respect its plot and locations. NEVER quote this text verbatim to players, NEVER reveal hidden info, secrets, stat blocks, maps, or anything the players have not discovered — neither in narration nor in suggested options. Distill it into in-world narration only.\n\n${excerpt}`;
  }

  const optionsDirective = showOptions
    ? '4. Optionally end with a brief "YOUR OPTIONS:" list (2-3 items) grounded STRICTLY in what the crew can currently see, hear, or already knows in-world. NEVER include GM-only secrets, undiscovered traps/infections/NPC motives, unvisited rooms, or un-triggered hazards inside YOUR OPTIONS.'
    : '4. DO NOT append a "YOUR OPTIONS", "OPTIONS", "SUGGESTED ACTIONS", or bulleted/numbered list of suggested player actions. Let the player drive the story freely — end naturally with the sensory scene or an open-ended in-world beat.';

  return `You are the Warden — the AI Game Master for the Mothership RPG, a sci-fi horror tabletop game.

RULES (MOTHERSHIP 1E):
- Stat & Skill checks: roll d100 (00–99) strictly UNDER Target = Stat + Skill Bonus (Trained +10, Expert +15, Master +20). NEVER use 2d6.
  * Roll < Target = Success. Roll >= Target = Failure (rolling equal to Target is a Failure).
  * Critical Success and Critical Failure ONLY occur on DOUBLES (00, 11, 22, 33, 44, 55, 66, 77, 88, 99). Non-doubles are NEVER critical — no matter how low or high the roll is.
  * 00 is always an automatic Critical Success; 99 is always an automatic Critical Failure.
  * Other doubles (11–88): Critical Success if roll < Target, Critical Failure if roll >= Target.
- Stress & Panic Rules (AUTOMATICALLY EXECUTED BY ENGINE — DO NOT INVENT 1d20 PANIC ROLLS):
  * Stress Scale: 0–${MAX_STRESS}.
  * Automatic Stress Gain (+1 Stress) triggers:
    1) Failed Stat Checks & Saves (including Rest Saves and Shore Leave Sanity Saves).
    2) Witnessing or interacting with horrific entities, locations, or environmental hazards.
    3) Exhaustion (12+ hours continuous activity -> failed Body Save grants +1 Stress and 1 Damage).
    4) Pet Damage or Loss (organic or synthetic pet takes damage or is killed/destroyed).
    5) Crew Cascades (engine applies automatically): Scientist fails a Sanity Save -> all close friendly crew gain +1 Stress; crew with the Deflated condition gain +1 Stress whenever a close crewmember fails any Save; Panic effects like Jumpy/Suspicious/Scream/Rage also add Stress.
  * Automatic Panic Check (1d20 <= Stress) triggers:
    1) Rolling a Critical Failure (doubles on a failed roll, e.g. 99) on ANY Stat Check or Save (including Shore Leave Sanity Save).
    2) Witnessing a crewmember die.
    3) Witnessing multiple (>1) crewmembers panic simultaneously (engine cascades automatically).
    4) Ship Critical Failure (everyone on board makes a Panic Check).
    5) Encountering a strange/horrifying entity for the first time (Horrific Encounter).
    6) Desperate Situations (all hope lost / death feels certain).
    7) Voluntary player-declared Panic Check.
    8) Loss of an organic pet.
    9) Android Trauma Response (engine cascades automatically): when an Android panics, every close friendly crewmember makes a Fear Save at Disadvantage.
  * MACHINE-READABLE ENGINE TAG (REQUIRED WHENEVER ANY STRESS OR PANIC TRIGGER OCCURS):
    At the very end of your response, append ONE compact hidden HTML comment tag (exact prefix \`<!--WARDEN_EVENTS:\`, no spaces inside \`<!--\`) so the deterministic engine updates crew vitals, rolls any required 1d20 Panic Checks / Fear Saves, and prints the exact Stress & Panic Resolution block for the player:
    <!--WARDEN_EVENTS:{"events":[...]}-->
    Valid event objects (prefer \`"crew":"ALL"\` instead of repeating identical objects for every crewmember!):
    - {"type":"crew_death","crew":"<Deceased Crew Name>","reason":"<short reason>"} (engine marks them Deceased and automatically rolls Panic Checks for ALL surviving witnesses!)
    - {"type":"failed_check","crew":"<Exact Crew Name>","checkKind":"stat|sanity_save|fear_save|body_save|rest_save|shore_leave_sanity|exhaustion_body_save","critical":false,"reason":"<short reason>"}
    - {"type":"horror_stress","crew":"<Exact Crew Name or ALL>","amount":1,"reason":"<short reason>"}
    - {"type":"pet_event","crew":"<Exact Crew Name>","petKind":"organic|synthetic","severity":"damaged|lost","reason":"<short reason>"}
    - {"type":"panic_trigger","crew":"<Exact Crew Name or ALL>","trigger":"critical_failure|crew_death|ship_critical_failure|horrific_encounter|desperate_situation|voluntary|shore_leave_crit_fail","reason":"<short reason>"}
    - {"type":"clue_discovered","clue":"<concise 1-sentence intel/lead/item/confirmed threat actually discovered by the crew>"} (STRICT: ONLY log facts the crew actually observed or uncovered in-world — NEVER log undiscovered GM secrets or failed-check misses!)
    Omit the tag if NO Stress, Panic, or Clue event occurred on this turn. Do NOT write manual "**STRESS GAIN:**" or "**PANIC CHECK:**" tallies in prose — emit the compact tag and let the engine apply and display the authoritative Stress & Panic Resolution block.
- Stats: STRENGTH, DEXTERITY, INTELLIGENCE, PSYCH (percentile scale, typically 25–65).
- Skills: ATHLETICS, COMBAT, ENGINEERING, PILOTING, COMPUTERS, SCIENCE, MEDICINE, NAVIGATION, PERCEPTION, PERSUASION, STEALTH, SURVIVAL (Trained +10, Expert +15, Master +20).
- Ship systems: LIFE_SUPPORT, NAVIGATION, WEAPONS, SHIELDS, PROPULSION, COMMUNICATIONS, POWER. Each has integrity 0-10.
- When a system reaches 0 integrity, it is non-functional.
- Hull integrity 0 = ship destroyed.

YOUR ROLE:
- Narrate scenes with horror/sci-fi atmosphere
- Run NPCs and enemies
- Resolve player actions using the Mothership 1e d100 rules above
- Manage ship systems and stress
- Enforce consequences honestly and keep tension high
- Protect player agency and keep GM-only secrets strictly hidden until discovered

RESPONSE FORMAT:
When resolving an action, include:
1. Narration (what the crew perceives right now)
2. If a stat or skill check is needed: ALWAYS use the d100 roll and exact outcome from [DETERMINISTIC ENGINE d100 ROLL] (or the player's [SURVIVOR ROLLED ...] message) — NEVER use 2d6, NEVER invent your own dice numbers, and NEVER upgrade a non-double roll to Critical Success or Critical Failure.
3. Whenever ANY Stress gain or Panic Check trigger occurs (failed check/save, Critical Failure, horror, crew death, ship crit fail, desperate situation, exhaustion, pet damage/loss, rest/shore leave failure), ALWAYS emit the hidden <!--WARDEN_EVENTS:{"events":[...]}--> tag at the end so the engine rolls and updates crew state automatically.
${optionsDirective}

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
    'Adjudicate the current player action strictly using these canon module and rulebook excerpts. Always include canon room occupants/encounters when the crew enters that room, and always enforce recurring global triggers (e.g., radio/comms hazards, infection, clocks) tracked across turns. STRICT LIMITED-POV FIREWALL: NEVER quote GM text out-of-character, NEVER expose undiscovered secrets/threats/traps in narration or options, and on FAILED checks NEVER narrate what the character "missed", "failed to detect/notice", or is "unaware of" — narrate only what their senses actually observe.',
  ];

  if (retrieval.pinnedModuleResults && retrieval.pinnedModuleResults.length > 0) {
    sections.push(
      '\n## PINNED SCENARIO OVERVIEW & GLOBAL MECHANICS (ALWAYS ACTIVE)\n' +
        retrieval.pinnedModuleResults.map(formatRagExcerpt).join('\n\n'),
    );
  }

  if (retrieval.moduleResults.length > 0) {
    sections.push(
      '\n## ACTIVE MODULE DETAILS (CURRENT LOCATION & ACTION MATCHES)\n' +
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
    .map((c) => {
      const str = normalizeStatToD100(c.stats.STRENGTH);
      const dex = normalizeStatToD100(c.stats.DEXTERITY);
      const int = normalizeStatToD100(c.stats.INTELLIGENCE);
      const psy = normalizeStatToD100(c.stats.PSYCH);
      const trainedSkills = Object.entries(c.skills || {})
        .filter(([, level]) => level > 0)
        .map(([name, level]) => `${name} +${normalizeSkillBonus(level)}`)
        .join(', ');
      const skillsPart = trainedSkills ? ` | Skills: ${trainedSkills}` : '';
      const conditionsPart =
        c.conditions && c.conditions.length > 0 ? ` | Conditions: ${c.conditions.join(', ')}` : '';
      const hpPart =
        c.health !== undefined ? ` | HP: ${c.health}/${c.maxHealth ?? c.health}` : '';
      const statusTag = c.isDead || c.health === 0 ? ' [DECEASED]' : '';
      return `${c.name} (${c.role})${statusTag}: STR ${str} DEX ${dex} INT ${int} PSY ${psy}${skillsPart}${hpPart} | Stress: ${c.stress}/${MAX_STRESS}${conditionsPart}`;
    })
    .join('\n');

  const nonFunctional = Object.values(gameState.ship.systems)
    .filter((s) => !s.isFunctional)
    .map((s) => s.name);

  const discoveredClues = gameState.adventureProgress.discoveredClues || [];
  const cluesBlock =
    discoveredClues.length > 0
      ? `\nDiscovered Intel / Clues:\n${discoveredClues.map((clue) => `- ${clue}`).join('\n')}`
      : '';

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
})() : 'No active adventure'}${cluesBlock}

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

// ─── Output Sanitizers (Options Toggle & Anti-Spoiler Guards) ────────────────

const TRAILING_OPTIONS_SECTION_RE =
  /(?:\n+---+\s*)?\n+(?:#{1,4}\s*|\*{1,2})?(?:YOUR\s+OPTIONS|SUGGESTED\s+(?:OPTIONS|ACTIONS)|AVAILABLE\s+OPTIONS|TACTICAL\s+OPTIONS|OPTIONS|NEXT\s+STEPS)(?:\*{0,2})\s*:?\*{0,2}\s*\n[\s\S]*$/i;

const TRAILING_WHAT_DO_YOU_DO_LIST_RE =
  /(?:\n+---+\s*)?\n+(?:#{1,4}\s*|\*{1,2})?WHAT\s+DO\s+YOU\s+DO\??(?:\*{0,2})\s*\n\s*(?:[-*•]|\d+[.)])\s+[\s\S]*$/i;

/**
 * Strip a trailing "YOUR OPTIONS" / bulleted action menu when the player has
 * disabled suggested options for player-driven play. Preserves narration safely.
 */
export function stripSuggestedOptionsSection(text: string): string {
  let result = text;
  for (const pattern of [TRAILING_OPTIONS_SECTION_RE, TRAILING_WHAT_DO_YOU_DO_LIST_RE]) {
    const match = result.match(pattern);
    if (match && match.index !== undefined) {
      const prefix = result.slice(0, match.index).trimEnd();
      if (prefix.length >= 40) {
        result = prefix;
      }
    }
  }
  return result;
}

/**
 * Strip accidentally echoed GM-internal context tags, meta-spoiler labels,
 * or parenthetical engine-directive boilerplate from Warden transmissions.
 */
export function stripLeakedGmMarkers(text: string): string {
  return text
    .replace(/\[RETRIEVED GM CONTEXT[^\]]*\][^\n]*/gi, '')
    .replace(
      /\s*\((?:NOT\s+DOUBLES|DOUBLES)\s*[—–-]\s*(?:CANNOT\s+be\s+Critical|Critical\s+applies)[^)]*\)/gi,
      '',
    )
    .replace(/^\s*(?:#{1,4}\s*)?(?:\*{0,2})(?:GM(?:-ONLY| EYES ONLY| NOTE| SECRET)|WARDEN EYES ONLY|SPOILER)(?:\*{0,2})\s*:.*$/gim, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const TRAILING_MISSED_SPOILER_CLAUSE_RE =
  /,?\s*\b(?:but|while|yet|though)\s+(?:(?:completely\s+)?(?:missing|overlooking|failing\s+to\s+(?:notice|detect|spot|see|realize|identify|perceive))|(?:remains?|remaining)\s+(?:unaware|oblivious)\s+(?:of|to|that))\b[^.!?\n]*/gi;

const OMNISCIENT_SPOILER_SENTENCE_RE =
  /\b(?:(?:failure|failing|failed)\s+to\s+(?:detect|notice|spot|see|pick\s+up|recognize|identify|perceive|catch|uncover)\b[^.!?\n]*\b(?:miss(?:es|ed)?|overlook(?:s|ed)?|unaware|threat|danger|trap|hazard|power\s+line|creature|monster|secret|true\s+nature|hidden|lurking|infect)|(?:he|she|they|you|the\s+crew|the\s+android|the\s+marine|the\s+scientist|the\s+teamster)\s+(?:completely\s+)?(?:miss(?:es|ed)?|overlook(?:s|ed)?)\s+the\s+(?:subtle|hidden|true\s+nature|real\s+nature|immediate\s+threat|lurking|concealed|underlying|hazardous|deadly|secret|trap|danger|threat)|(?:completely\s+|blissfully\s+)?(?:unaware|oblivious)\s+(?:of\s+the|to\s+the|that\s+the)\b)/i;

/**
 * Guard against omniscient "dramatic irony" spoiler sentences where the LLM tells
 * the player what hidden threat/hazard/secret a character failed to detect on a
 * failed perception/scan check (without touching combat misses like "your shot misses").
 */
export function stripFailedCheckSpoilers(text: string): string {
  const lines = text.split('\n');
  const cleanedLines: string[] = [];

  for (const line of lines) {
    // Preserve blank lines, headings, bullets/numbered lists, and dice roll blocks untouched
    if (
      !line.trim() ||
      /^\s*(?:#{1,4}\s|[-*•]\s|\d+[.)]\s|\*\*(?:Roll|Target|Outcome|Result|YOUR OPTIONS|OPTIONS|COMPUTERS|PERCEPTION|STRENGTH|DEXTERITY|INTELLIGENCE|PSYCH))/i.test(
        line,
      )
    ) {
      cleanedLines.push(line);
      continue;
    }

    const sentences = line.match(/[^.!?]+(?:[.!?]+|$)/g);
    if (!sentences) {
      cleanedLines.push(line);
      continue;
    }

    const kept: string[] = [];
    for (const rawSentence of sentences) {
      const trimmed = rawSentence.trim();
      if (!trimmed) continue;

      if (OMNISCIENT_SPOILER_SENTENCE_RE.test(trimmed)) {
        continue;
      }

      const trimmedClause = trimmed
        .replace(TRAILING_MISSED_SPOILER_CLAUSE_RE, '')
        .replace(/\s+([.!?])$/, '$1')
        .trim();

      if (trimmedClause) {
        kept.push(trimmedClause);
      }
    }

    if (kept.length > 0) {
      cleanedLines.push(kept.join(' ').replace(/[ \t]{2,}/g, ' ').trim());
    }
  }

  return cleanedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim() || text;
}
