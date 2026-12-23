import type { CrewMember, SkillCheckResult, StressCheckResult, StatName, StatValue } from '../types';

// ─── Mothership 1e d100 Dice Engine ──────────────────────────────────────────
// Official Mothership 1e mechanics:
// - Stat/Skill checks: roll d100 (00–99) strictly UNDER Target (Stat + Skill bonus).
// - Skill bonuses: Trained +10, Expert +15, Master +20.
// - Criticals: ONLY on doubles (00, 11, 22, 33, 44, 55, 66, 77, 88, 99).
//   * 00 is always a Critical Success; 99 is always a Critical Failure.
//   * Other doubles: Critical Success if roll < target, Critical Failure if roll >= target.
//   * Non-doubles can NEVER be Critical Success or Critical Failure.
// - Panic Checks: roll 1d20 vs Stress (roll <= stress triggers Panic).

/**
 * Normalize legacy 0–3 prototype stats into Mothership 1e percentile stats (25–55)
 * while leaving authentic percentile stats (>5) untouched.
 */
export function normalizeStatToD100(stat: StatValue): number {
  if (stat <= 5) {
    return 25 + Math.max(0, Math.round(stat)) * 10;
  }
  return Math.round(stat);
}

/**
 * Convert skill tier (0=Untrained, 1=Trained, 2=Expert, 3=Master) to Mothership 1e
 * percentile bonus (+0 / +10 / +15 / +20). Direct bonuses (>=10) pass through unchanged.
 */
export function normalizeSkillBonus(skillLevelOrBonus: number = 0): number {
  if (skillLevelOrBonus <= 0) return 0;
  if (skillLevelOrBonus >= 10) return Math.round(skillLevelOrBonus);
  if (skillLevelOrBonus === 1) return 10;
  if (skillLevelOrBonus === 2) return 15;
  return 20;
}

/** Roll percentile dice: integer 0..99 (displayed as 00..99). */
export function rollD100(): number {
  return Math.floor(Math.random() * 100);
}

/** Roll 1d20 (1..20) for Mothership 1e Panic Checks. */
export function rollD20(): number {
  return Math.floor(Math.random() * 20) + 1;
}

/** Format a d100 integer (0..99) as two-digit Mothership notation ("00".."99"). */
export function formatD100(roll: number): string {
  const clamped = Math.max(0, Math.min(99, Math.floor(roll)));
  return String(clamped).padStart(2, '0');
}

/** True iff roll is a Mothership 1e double (00, 11, 22, ..., 99). */
export function isD100Double(roll: number): boolean {
  if (!Number.isInteger(roll) || roll < 0 || roll > 99) return false;
  return Math.floor(roll / 10) === roll % 10;
}

// ─── Stat & Skill Checks (d100 Roll-Under) ───────────────────────────────────

/**
 * Deterministically evaluate a Mothership 1e d100 check (00–99) strictly under Target.
 */
export function evaluateSkillRoll(
  roll: number,
  stat: StatValue,
  skillBonus: number = 0,
): SkillCheckResult {
  const clampedRoll = Math.max(0, Math.min(99, Math.floor(roll)));
  const tens = Math.floor(clampedRoll / 10);
  const ones = clampedRoll % 10;
  const effectiveStat = normalizeStatToD100(stat);
  const effectiveBonus = normalizeSkillBonus(skillBonus);
  const targetNumber = effectiveStat + effectiveBonus;

  const isDoubles = tens === ones;
  const success = clampedRoll === 0 ? true : clampedRoll === 99 ? false : clampedRoll < targetNumber;
  const critical = isDoubles;

  return {
    success,
    critical,
    value: clampedRoll,
    dice: [tens, ones],
    stat: effectiveStat,
    skillBonus: effectiveBonus,
    targetNumber,
  };
}

/**
 * Roll a Mothership 1e d100 stat/skill check.
 */
export function rollSkill(
  stat: StatValue,
  skillBonus: number = 0,
): SkillCheckResult {
  return evaluateSkillRoll(rollD100(), stat, skillBonus);
}

// ─── Deterministic Per-Turn Roll Context for AI Warden ───────────────────────

export interface DeterministicRollContext {
  roll: number;
  formattedRoll: string;
  isDoubles: boolean;
  crewStatSummary: string[];
}

const STAT_KEYS: StatName[] = ['STRENGTH', 'DEXTERITY', 'INTELLIGENCE', 'PSYCH'];

/**
 * Roll a fair deterministic d100 (00–99) in TypeScript and summarize exact
 * roll-under outcomes against each crew member's stats so the LLM Warden
 * never invents dice or hallucinates criticals.
 */
export function createDeterministicRollContext(
  crew: CrewMember[] = [],
  rollOverride?: number,
): DeterministicRollContext {
  const roll = rollOverride !== undefined ? Math.max(0, Math.min(99, Math.floor(rollOverride))) : rollD100();
  const formattedRoll = formatD100(roll);
  const isDoubles = isD100Double(roll);

  const labelOutcome = (target: number) => {
    const res = evaluateSkillRoll(roll, target, 0);
    if (res.critical) return res.success ? 'CRIT SUCCESS' : 'CRIT FAILURE';
    return res.success ? 'Success' : 'Failure';
  };

  const crewStatSummary = crew.map((member) => {
    const parts = STAT_KEYS.map((key) => {
      const base = normalizeStatToD100(member.stats[key]);
      const short = key.slice(0, 3);
      return `${short}(${base})=${labelOutcome(base)} / +10:${labelOutcome(base + 10)} / +15:${labelOutcome(base + 15)}`;
    });
    return `  * ${member.name}: ${parts.join(' | ')}`;
  });

  return {
    roll,
    formattedRoll,
    isDoubles,
    crewStatSummary,
  };
}

/**
 * Format an authoritative Mothership 1e d100 roll directive for the Warden's turn prompt.
 */
export function formatDeterministicRollDirective(ctx: DeterministicRollContext): string {
  const lines = [
    '[DETERMINISTIC ENGINE d100 ROLL — AUTHORITATIVE]',
    'Mothership 1e is a d100 roll-under game (00–99). NEVER use 2d6 and NEVER invent your own dice numbers.',
    'If this action requires a Stat or Skill Check, you MUST use this exact engine roll (display ONLY the clean roll number to the player, e.g. "**Roll:** 47", never echo internal rule notes):',
    `- d100 Rolled: ${ctx.formattedRoll}`,
    `- Doubles Status (GM-only, do not echo verbatim): ${ctx.isDoubles ? 'DOUBLES — Critical applies (< target = Critical Success, >= target = Critical Failure; 00 always Crit Success, 99 always Crit Failure)' : 'NOT DOUBLES — CANNOT be Critical Success or Critical Failure under any circumstance'}`,
    '- Rule: Roll strictly UNDER Target (Stat + Skill Bonus: Trained +10, Expert +15, Master +20).',
  ];

  if (ctx.crewStatSummary.length > 0) {
    lines.push('- Pre-computed outcomes for active crew:');
    lines.push(...ctx.crewStatSummary);
  }

  lines.push('If the player action is trivial and needs no check, omit dice and narrate directly.');
  return lines.join('\n');
}

/**
 * Guard against LLM outcome-label hallucinations on non-double rolls:
 * 1. Inspects explicit d100 roll lines (`Result: 47 ... Outcome: Critical ...`) and
 *    ALWAYS downgrades Critical Success/Failure when the rolled number is NOT doubles.
 * 2. When `allowCritical === false`, downgrades any remaining mechanical Critical
 *    Success/Failure outcome labels to normal Success/Failure.
 */
export function enforceRollCritGuard(responseText: string, allowCritical: boolean): string {
  // Pass 1a: Catch explicit d100 check blocks where the printed roll (00–99) is not doubles
  let sanitized = responseText.replace(
    /(\*{0,2}(?:Result|Roll):?\*{0,2}[^\n]*?\b(\d{2})\b[^\n]*\n\s*\*{0,2}Outcome:?\*{0,2}\s*\*{0,2})Critical\s+(Success|Failure)(\*{0,2})/gi,
    (match, prefix: string, rollStr: string, kind: string, suffix: string) => {
      const n = parseInt(rollStr, 10);
      if (isD100Double(n)) return match;
      return `${prefix}${kind}${suffix}`;
    },
  );

  // Pass 1b: Catch single-line d100 results like "Result: 47 vs 55 — Critical Success"
  sanitized = sanitized.replace(
    /(\*{0,2}(?:Result|Roll):?\*{0,2}[^\n]*?\b(\d{2})\b[^\n]*?[=→—–-]\s*\*{0,2})Critical\s+(Success|Failure)(\*{0,2})/gi,
    (match, prefix: string, rollStr: string, kind: string, suffix: string) => {
      const n = parseInt(rollStr, 10);
      if (isD100Double(n)) return match;
      return `${prefix}${kind}${suffix}`;
    },
  );

  if (allowCritical) return sanitized;

  // Pass 2: Engine roll was NOT doubles -> no mechanical outcome line may be Critical
  return sanitized
    .replace(
      /(\*{0,2}Outcome:?\*{0,2}\s*\*{0,2})Critical\s+(Success|Failure)(\*{0,2})/gi,
      '$1$2$3',
    )
    .replace(
      /(\*{0,2}Result:?\*{0,2}[^\n]*?[=→—–-]\s*\*{0,2})Critical\s+(Success|Failure)(\*{0,2})/gi,
      '$1$2$3',
    )
    .replace(
      /(\(\s*)Critical\s+(Success|Failure)(\s*\))/gi,
      '$1$2$3',
    );
}

// ─── Panic / Stress Checks (1d20 vs Stress) ──────────────────────────────────

/**
 * Roll a Mothership 1e Panic Check: 1d20 vs current Stress.
 * If roll <= stressLevel, the crew member panics / suffers a breakdown.
 */
export function rollStress(stressLevel: number): StressCheckResult {
  const roll = rollD20();
  const breakdown = roll <= stressLevel;

  return {
    breakdown,
    roll,
    stressLevel,
  };
}
