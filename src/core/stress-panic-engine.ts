import type { CrewMember } from '../types';
import { formatD100, isD100Double, normalizeStatToD100, rollD100, rollD20 } from './dice';
import { applyBreakdown, MAX_STRESS } from './stress';

// ─── Mothership 1e Automatic Stress & Panic Engine ───────────────────────────
// Implements the full Mothership 1e Stress & Panic rule set deterministically
// in TypeScript so crew vitals update automatically and every required roll &
// outcome is surfaced clearly in the Warden narration.

export type CheckKind =
  | 'stat'
  | 'sanity_save'
  | 'fear_save'
  | 'body_save'
  | 'rest_save'
  | 'shore_leave_sanity'
  | 'exhaustion_body_save';

export type PanicTriggerKind =
  | 'critical_failure'
  | 'crew_death'
  | 'multiple_panics'
  | 'ship_critical_failure'
  | 'horrific_encounter'
  | 'desperate_situation'
  | 'voluntary'
  | 'android_panic_fear_save_crit'
  | 'organic_pet_loss'
  | 'shore_leave_crit_fail';

export type WardenStressPanicEvent =
  | {
      type: 'failed_check';
      crew: string;
      checkKind?: CheckKind;
      critical?: boolean;
      reason?: string;
    }
  | {
      type: 'horror_stress';
      crew: string; // crew name or 'ALL'
      amount?: number;
      reason?: string;
    }
  | {
      type: 'pet_event';
      crew: string;
      petKind?: 'organic' | 'synthetic';
      severity: 'damaged' | 'lost';
      reason?: string;
    }
  | {
      type: 'crew_death';
      crew: string; // deceased crew member's name
      reason?: string;
    }
  | {
      type: 'panic_trigger';
      crew: string; // crew name or 'ALL'
      trigger: PanicTriggerKind;
      reason?: string;
    }
  | {
      type: 'clue_discovered';
      clue: string; // concise player-observed clue/intel
    };

export interface PanicTableEntry {
  minRoll: number;
  maxRoll: number;
  name: string;
  description: string;
  conditionToAdd?: string;
  selfStressDelta?: number;
  nearbyStressDelta?: number;
  triggersBreakdown?: boolean;
}

/**
 * Mothership 1e 1d20 Panic Effect Table (includes Deflated, Jumpy, Suspicious, Rage, etc.)
 */
export const PANIC_TABLE: readonly PanicTableEntry[] = [
  {
    minRoll: 1,
    maxRoll: 1,
    name: 'Adrenaline Rush',
    description: 'Advantage on all rolls for the next 2d10 minutes; reduce Stress by 1d5.',
  },
  {
    minRoll: 2,
    maxRoll: 2,
    name: 'Nervous',
    description: 'Gain 1 Stress.',
    selfStressDelta: 1,
  },
  {
    minRoll: 3,
    maxRoll: 3,
    name: 'Jumpy',
    description: 'Gain 1 Stress; Disadvantage on next roll.',
    conditionToAdd: 'Jumpy',
    selfStressDelta: 1,
  },
  {
    minRoll: 4,
    maxRoll: 4,
    name: 'Overwhelmed',
    description: 'All actions and saves at Disadvantage for 1d10 minutes.',
    conditionToAdd: 'Overwhelmed',
  },
  {
    minRoll: 5,
    maxRoll: 5,
    name: 'Coward',
    description: 'Must retreat from danger; gain Disadvantage on Fear Saves.',
    conditionToAdd: 'Coward',
  },
  {
    minRoll: 6,
    maxRoll: 6,
    name: 'Frightened',
    description: 'Develop a sudden phobia of the immediate threat.',
    conditionToAdd: 'Frightened',
  },
  {
    minRoll: 7,
    maxRoll: 7,
    name: 'Nightmares',
    description: 'Disadvantage on Rest Saves until Shore Leave.',
    conditionToAdd: 'Nightmares',
  },
  {
    minRoll: 8,
    maxRoll: 8,
    name: 'Loss of Confidence',
    description: 'Cannot benefit from skill bonuses on next failed check.',
    conditionToAdd: 'Shaken',
  },
  {
    minRoll: 9,
    maxRoll: 9,
    name: 'Deflated',
    description: 'Whenever a close crewmember fails a Save, gain 1 Stress.',
    conditionToAdd: 'Deflated',
  },
  {
    minRoll: 10,
    maxRoll: 10,
    name: 'Doomed',
    description: 'All Critical Successes are instead Critical Failures until relieved.',
    conditionToAdd: 'Doomed',
  },
  {
    minRoll: 11,
    maxRoll: 11,
    name: 'Suspicious',
    description: 'Distrusts allies; all close crewmembers gain 1 Stress.',
    conditionToAdd: 'Suspicious',
    nearbyStressDelta: 1,
  },
  {
    minRoll: 12,
    maxRoll: 12,
    name: 'Haunted',
    description: 'Paranoid visions; gain 1 Stress.',
    conditionToAdd: 'Haunted',
    selfStressDelta: 1,
  },
  {
    minRoll: 13,
    maxRoll: 13,
    name: 'Paranoid',
    description: 'Refuses aid from allies for 1d10 hours.',
    conditionToAdd: 'Paranoid',
  },
  {
    minRoll: 14,
    maxRoll: 14,
    name: 'Freeze',
    description: 'Incapacitated and unable to act for 1 round.',
    conditionToAdd: 'Frozen',
  },
  {
    minRoll: 15,
    maxRoll: 15,
    name: 'Flight',
    description: 'Flees immediately toward the nearest perceived exit or cover.',
    conditionToAdd: 'Fleeing',
  },
  {
    minRoll: 16,
    maxRoll: 16,
    name: 'Scream',
    description: 'Lets out an involuntary scream; all close crewmembers gain 1 Stress.',
    nearbyStressDelta: 1,
  },
  {
    minRoll: 17,
    maxRoll: 17,
    name: 'Rage',
    description: 'Lashes out violently at nearest target; self and close crewmembers gain 1 Stress.',
    conditionToAdd: 'Rage',
    selfStressDelta: 1,
    nearbyStressDelta: 1,
    triggersBreakdown: true,
  },
  {
    minRoll: 18,
    maxRoll: 18,
    name: 'Catatonic',
    description: 'Collapses unresponsive for 1d10 minutes.',
    conditionToAdd: 'Catatonic',
    triggersBreakdown: true,
  },
  {
    minRoll: 19,
    maxRoll: 19,
    name: 'Compulsive',
    description: 'Suffers a psychological breakdown and develops a compulsion.',
    triggersBreakdown: true,
  },
  {
    minRoll: 20,
    maxRoll: 20,
    name: 'Heart Attack',
    description: 'Catastrophic physiological shock — immediate breakdown and critical danger.',
    conditionToAdd: 'Shock',
    triggersBreakdown: true,
  },
];

export function lookupPanicEffect(roll: number): PanicTableEntry {
  const clamped = Math.max(1, Math.min(20, Math.floor(roll)));
  return (
    PANIC_TABLE.find((entry) => clamped >= entry.minRoll && clamped <= entry.maxRoll) ||
    PANIC_TABLE[PANIC_TABLE.length - 1]
  );
}

export interface StressPanicRng {
  rollD20: () => number;
  rollD100: () => number;
}

const DEFAULT_RNG: StressPanicRng = {
  rollD20,
  rollD100,
};

export interface StressPanicResolutionResult {
  updatedCrew: CrewMember[];
  logs: string[];
  formattedBlock: string;
  hasChanges: boolean;
}

// ─── Structured Tag Extraction & Fallback Outcome Parsing ────────────────────

// Tolerates stray spaces (`<! --WARDEN_EVENTS:`) AND truncated end-of-output (no closing `-->`)
const WARDEN_EVENTS_TAG_RE = /<!\s*--\s*WARDEN_EVENTS\s*:\s*([\s\S]*?)(?:--\s*>|$)/gi;

/**
 * Extract hidden `<!--WARDEN_EVENTS:{...}-->` payloads emitted by the AI Warden
 * and ALWAYS strip the machine-readable tag (even if malformed or truncated mid-JSON).
 * If truncated mid-JSON, salvages every complete `{...}` event object written so far.
 */
export function extractWardenEvents(rawText: string): {
  cleanText: string;
  events: WardenStressPanicEvent[];
} {
  const events: WardenStressPanicEvent[] = [];
  const cleanText = rawText
    .replace(WARDEN_EVENTS_TAG_RE, (_match, jsonBody: string) => {
      const trimmed = jsonBody.trim();
      let parsedSuccessfully = false;
      try {
        const parsed = JSON.parse(trimmed) as { events?: unknown[] } | unknown[];
        const list = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object' && Array.isArray(parsed.events)
          ? parsed.events
          : [];
        for (const item of list) {
          const validated = validateEvent(item);
          if (validated) events.push(validated);
        }
        parsedSuccessfully = true;
      } catch {
        // Fallback below salvages complete `{...}` objects from truncated JSON
      }

      if (!parsedSuccessfully) {
        const objMatches = trimmed.match(/\{[^{}]*\}/g) || [];
        for (const snippet of objMatches) {
          try {
            const validated = validateEvent(JSON.parse(snippet));
            if (validated) events.push(validated);
          } catch {
            // Skip incomplete trailing fragment
          }
        }
      }
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { cleanText, events };
}

function validateEvent(raw: unknown): WardenStressPanicEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const type = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : '';
  const crew = typeof obj.crew === 'string' && obj.crew.trim() ? obj.crew.trim() : '';
  const reason = typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim() : undefined;

  if (type === 'failed_check' && crew) {
    const rawKind = typeof obj.checkKind === 'string' ? obj.checkKind.trim().toLowerCase() : 'stat';
    const validKinds: CheckKind[] = [
      'stat',
      'sanity_save',
      'fear_save',
      'body_save',
      'rest_save',
      'shore_leave_sanity',
      'exhaustion_body_save',
    ];
    const checkKind: CheckKind = validKinds.includes(rawKind as CheckKind)
      ? (rawKind as CheckKind)
      : 'stat';
    return {
      type: 'failed_check',
      crew,
      checkKind,
      critical: Boolean(obj.critical),
      reason,
    };
  }

  if (type === 'horror_stress' && crew) {
    const amount =
      typeof obj.amount === 'number' && Number.isFinite(obj.amount) && obj.amount > 0
        ? Math.min(5, Math.round(obj.amount))
        : 1;
    return { type: 'horror_stress', crew, amount, reason };
  }

  if (type === 'pet_event' && crew) {
    const severity = obj.severity === 'lost' ? 'lost' : 'damaged';
    const petKind = obj.petKind === 'synthetic' ? 'synthetic' : 'organic';
    return { type: 'pet_event', crew, petKind, severity, reason };
  }

  if (type === 'crew_death' && crew) {
    return { type: 'crew_death', crew, reason };
  }

  if (type === 'clue_discovered') {
    const rawClue =
      typeof obj.clue === 'string'
        ? obj.clue
        : typeof obj.text === 'string'
        ? obj.text
        : typeof obj.reason === 'string'
        ? obj.reason
        : '';
    const clue = rawClue.replace(/\s+/g, ' ').trim().slice(0, 180);
    if (clue.length >= 3) {
      return { type: 'clue_discovered', clue };
    }
    return null;
  }

  if (type === 'panic_trigger' && crew) {
    const rawTrigger =
      typeof obj.trigger === 'string' ? obj.trigger.trim().toLowerCase() : 'desperate_situation';
    const validTriggers: PanicTriggerKind[] = [
      'critical_failure',
      'crew_death',
      'multiple_panics',
      'ship_critical_failure',
      'horrific_encounter',
      'desperate_situation',
      'voluntary',
      'android_panic_fear_save_crit',
      'organic_pet_loss',
      'shore_leave_crit_fail',
    ];
    const trigger: PanicTriggerKind = validTriggers.includes(rawTrigger as PanicTriggerKind)
      ? (rawTrigger as PanicTriggerKind)
      : 'desperate_situation';
    return { type: 'panic_trigger', crew, trigger, reason };
  }

  return null;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isCrewDead(member: CrewMember): boolean {
  return Boolean(
    member.isDead ||
      member.health === 0 ||
      member.conditions?.some((c) => c.toLowerCase() === 'deceased'),
  );
}

/**
 * Deterministic safety-net detector: scans the Warden's prose (and salvaged event
 * reasons) so failed Stat Checks, Saves, Critical Failures, Ship Critical Failures,
 * Crewmember Deaths, and Horrific Encounters ALWAYS apply Stress & Panic Checks
 * automatically even if the LLM omits or truncates `<!--WARDEN_EVENTS:...-->`.
 */
export function detectFallbackEventsFromText(
  text: string,
  crew: CrewMember[],
  existingEvents: readonly WardenStressPanicEvent[],
): WardenStressPanicEvent[] {
  const detected: WardenStressPanicEvent[] = [];
  const outcomeRe = /\*{0,2}Outcome:?\*{0,2}\s*\*{0,2}(Critical\s+)?Failure\*{0,2}/gi;

  // 1. Detect failed Stat Checks, Saves, Critical Failures, and Ship Critical Failures
  let match: RegExpExecArray | null;
  while ((match = outcomeRe.exec(text)) !== null) {
    const isCritical = Boolean(match[1]);
    // Inspect the preceding 260 chars (the check header + roll/target lines)
    const windowStart = Math.max(0, match.index - 260);
    const context = text.slice(windowStart, match.index + match[0].length);
    const lowerCtx = context.toLowerCase();

    // Ship Critical Failure -> everyone on board makes a Panic Check
    if (
      isCritical &&
      /\b(?:ship|vessel|hull|thruster|navigation\s+system|ship\s+check|ship\s+save)\b/i.test(context) &&
      !crew.some((c) => lowerCtx.includes(c.name.toLowerCase()))
    ) {
      const alreadyHasShipCrit = existingEvents.some(
        (e) => e.type === 'panic_trigger' && e.trigger === 'ship_critical_failure',
      );
      if (!alreadyHasShipCrit) {
        detected.push({
          type: 'panic_trigger',
          crew: 'ALL',
          trigger: 'ship_critical_failure',
          reason: 'Ship Critical Failure',
        });
      }
      continue;
    }

    // Match the living crew member named closest to this Outcome line
    let matchedMember: CrewMember | undefined;
    let bestPos = -1;
    for (const member of crew) {
      if (isCrewDead(member)) continue;
      const idx = lowerCtx.lastIndexOf(member.name.toLowerCase());
      if (idx > bestPos) {
        bestPos = idx;
        matchedMember = member;
      }
    }

    // If only 1 living crewmember exists, default to them; otherwise skip if truly ambiguous
    const livingCrew = crew.filter((c) => !isCrewDead(c));
    if (!matchedMember && livingCrew.length === 1) {
      matchedMember = livingCrew[0];
    }
    if (!matchedMember) continue;

    // Avoid duplicating a failed_check already reported by structured events for this crewmember
    const alreadyCovered = existingEvents.some(
      (e) =>
        e.type === 'failed_check' &&
        e.crew.toLowerCase() === matchedMember!.name.toLowerCase(),
    );
    if (alreadyCovered) continue;

    const checkKind = inferCheckKindFromContext(lowerCtx);
    const labelMatch = context.match(/\*\*([A-Z0-9/\s-]{3,42}(?:CHECK|SAVE)[^*\n]*)\*\*/);
    const reason = labelMatch
      ? `Failed ${labelMatch[1].trim()}`
      : isCritical
      ? `Critical Failure (${formatCheckKindLabel(checkKind)})`
      : `Failed ${formatCheckKindLabel(checkKind)}`;

    detected.push({
      type: 'failed_check',
      crew: matchedMember.name,
      checkKind,
      critical: isCritical,
      reason,
    });
  }

  // 2. Detect Crewmember Death in narration or salvaged event reasons (only for currently living crew!)
  const combinedReasonText = [
    text,
    ...existingEvents.map((e) => ('reason' in e ? e.reason || '' : '')),
  ].join('\n');

  const alreadyReportedDeaths = new Set(
    existingEvents
      .filter((e) => e.type === 'crew_death')
      .map((e) => e.crew.toLowerCase()),
  );

  for (const member of crew) {
    if (isCrewDead(member)) continue;
    if (alreadyReportedDeaths.has(member.name.toLowerCase())) continue;

    const escaped = escapeRegExp(member.name);
    const deathPatterns = [
      new RegExp(`\\b${escaped}\\b[^.\\n]{0,40}\\b(?:is\\s+dead|is\\s+deceased|dies|has\\s+died|was\\s+killed|is\\s+killed|perishes)\\b`, 'i'),
      new RegExp(`\\*{0,2}${escaped}:?\\*{0,2}\\s*(?:[-—–:]\\s*)?\\*{0,2}(?:Deceased|Dead|KIA)\\*{0,2}`, 'i'),
      new RegExp(`\\b(?:death\\s+of|loss\\s+of)\\s+(?:your\\s+colleague\\s+)?${escaped}\\b`, 'i'),
    ];

    if (deathPatterns.some((re) => re.test(combinedReasonText))) {
      detected.push({
        type: 'crew_death',
        crew: member.name,
        reason: `${member.name} died`,
      });
      alreadyReportedDeaths.add(member.name.toLowerCase());
    }
  }

  // 3. Detect Horrific Encounter / Horror Stress mentioned in prose when not already covered by structured events
  const hasAnyHorrorStress = existingEvents.some((e) => e.type === 'horror_stress');
  const hasAnyPanicEvent =
    existingEvents.some((e) => e.type === 'panic_trigger' || e.type === 'crew_death') ||
    detected.some((e) => e.type === 'panic_trigger' || e.type === 'crew_death');

  const horrificEncounterRe =
    /\b(?:witnessed?\s+(?:a\s+|the\s+)?horrific|horror\s+of\s+the\s+encounter|horrifying\s+(?:entity|creature|monster|sight)|emerging\s+from\s+(?:the\s+)?(?:body|chest|corpse|marine)|carcinid\s+emergence)\b/i;

  if (horrificEncounterRe.test(combinedReasonText)) {
    // If truncated tag only covered SOME living crew with horror_stress, top up remaining living crew
    const horrorCoveredNames = new Set(
      existingEvents
        .filter((e) => e.type === 'horror_stress')
        .map((e) => e.crew.toLowerCase()),
    );
    const horrorCoveredAll = horrorCoveredNames.has('all');
    if (!horrorCoveredAll) {
      for (const member of crew) {
        if (isCrewDead(member) || alreadyReportedDeaths.has(member.name.toLowerCase())) continue;
        if (!horrorCoveredNames.has(member.name.toLowerCase())) {
          detected.push({
            type: 'horror_stress',
            crew: member.name,
            amount: 1,
            reason: 'Witnessed horrific entity',
          });
        }
      }
    }

    if (!hasAnyPanicEvent && !hasAnyHorrorStress) {
      detected.push({
        type: 'panic_trigger',
        crew: 'ALL',
        trigger: 'horrific_encounter',
        reason: 'Horrific encounter',
      });
    } else if (!hasAnyPanicEvent) {
      detected.push({
        type: 'panic_trigger',
        crew: 'ALL',
        trigger: 'horrific_encounter',
        reason: 'Witnessed horrific entity',
      });
    }
  }

  return detected;
}

function inferCheckKindFromContext(lowerCtx: string): CheckKind {
  if (lowerCtx.includes('shore leave')) return 'shore_leave_sanity';
  if (lowerCtx.includes('rest save')) return 'rest_save';
  if (lowerCtx.includes('exhaustion') && lowerCtx.includes('body')) return 'exhaustion_body_save';
  if (lowerCtx.includes('sanity save') || lowerCtx.includes('sanity check')) return 'sanity_save';
  if (lowerCtx.includes('fear save') || lowerCtx.includes('fear check')) return 'fear_save';
  if (lowerCtx.includes('body save') || lowerCtx.includes('body check')) return 'body_save';
  return 'stat';
}

function isSaveCheckKind(kind: CheckKind): boolean {
  return kind !== 'stat';
}

function formatCheckKindLabel(kind: CheckKind): string {
  switch (kind) {
    case 'sanity_save':
      return 'Sanity Save';
    case 'fear_save':
      return 'Fear Save';
    case 'body_save':
      return 'Body Save';
    case 'rest_save':
      return 'Rest Save';
    case 'shore_leave_sanity':
      return 'Shore Leave Sanity Save';
    case 'exhaustion_body_save':
      return 'Exhaustion Body Save';
    default:
      return 'Stat Check';
  }
}

function formatPanicTriggerLabel(trigger: PanicTriggerKind): string {
  switch (trigger) {
    case 'critical_failure':
      return 'Critical Failure';
    case 'crew_death':
      return 'Witnessing Crewmember Death';
    case 'multiple_panics':
      return 'Multiple Panics Cascade';
    case 'ship_critical_failure':
      return 'Ship Critical Failure';
    case 'horrific_encounter':
      return 'Horrific Encounter';
    case 'desperate_situation':
      return 'Desperate Situation';
    case 'voluntary':
      return 'Voluntary Panic Check';
    case 'android_panic_fear_save_crit':
      return 'Critical Failure on Fear Save (Android Panic)';
    case 'organic_pet_loss':
      return 'Loss of Organic Pet';
    case 'shore_leave_crit_fail':
      return 'Shore Leave Critical Failure';
    default:
      return 'Panic Trigger';
  }
}

// ─── Core Deterministic Resolution Engine ────────────────────────────────────

function resolveTargetCrewIndices(
  crew: CrewMember[],
  selector: string,
  options: { includeDead?: boolean } = {},
): number[] {
  const clean = selector.trim().toLowerCase();
  if (!clean) return [];
  const isEligible = (m: CrewMember) => Boolean(options.includeDead) || !isCrewDead(m);

  if (clean === 'all' || clean === 'crew' || clean === 'everyone' || clean === 'all crew') {
    const indices: number[] = [];
    crew.forEach((m, idx) => {
      if (isEligible(m)) indices.push(idx);
    });
    return indices;
  }
  const exactIdx = crew.findIndex(
    (c) => (c.name.toLowerCase() === clean || c.id.toLowerCase() === clean) && isEligible(c),
  );
  if (exactIdx >= 0) return [exactIdx];

  const partialIdx = crew.findIndex(
    (c) =>
      (c.name.toLowerCase().includes(clean) || clean.includes(c.name.toLowerCase())) &&
      isEligible(c),
  );
  return partialIdx >= 0 ? [partialIdx] : [];
}

function hasCondition(member: CrewMember, conditionName: string): boolean {
  const lower = conditionName.toLowerCase();
  return Boolean(
    member.conditions?.some((c) => c.toLowerCase() === lower) ||
      member.compulsion?.toLowerCase() === lower,
  );
}

function addCondition(member: CrewMember, conditionName: string): CrewMember {
  const existing = member.conditions || [];
  if (existing.some((c) => c.toLowerCase() === conditionName.toLowerCase())) {
    return member;
  }
  return {
    ...member,
    conditions: [...existing, conditionName],
  };
}

/**
 * Execute all Stress & Panic triggers deterministically, including every Mothership 1e
 * cascade:
 * - Scientist failed Sanity Save -> close crew +1 Stress
 * - Deflated condition -> +1 Stress whenever a close crewmember fails a Save
 * - Critical Failure / Shore Leave Crit Fail / Organic Pet Loss -> Panic Check (1d20 <= Stress)
 * - Panic Table effects (Jumpy, Suspicious, Deflated, Scream, Rage, Breakdown)
 * - Android Panic -> close crew Fear Save at Disadvantage (fail: +1 Stress; crit fail: +1 Stress + Panic Check)
 * - Multiple Panics (2+ panics in one turn) -> remaining non-panicking crew roll Panic Checks
 */
export function resolveStressAndPanicEvents(
  initialCrew: CrewMember[],
  events: readonly WardenStressPanicEvent[],
  rng: StressPanicRng = DEFAULT_RNG,
): StressPanicResolutionResult {
  if (events.length === 0 || initialCrew.length === 0) {
    return { updatedCrew: initialCrew, logs: [], formattedBlock: '', hasChanges: false };
  }

  const crew: CrewMember[] = initialCrew.map((m) => ({
    ...m,
    stats: { ...m.stats },
    skills: { ...m.skills },
    conditions: m.conditions ? [...m.conditions] : [],
  }));

  const logs: string[] = [];
  const panickedIds = new Set<string>();
  const pendingPanicQueue: Array<{ idx: number; trigger: PanicTriggerKind; reason: string }> = [];
  let multiplePanicCascadeFired = false;

  const grantStress = (idx: number, amount: number, reason: string) => {
    if (amount <= 0) return;
    const member = crew[idx];
    if (isCrewDead(member)) return;
    const before = member.stress;
    const after = Math.min(MAX_STRESS, before + amount);
    crew[idx] = {
      ...member,
      stress: after,
      sanity: Math.max(0, MAX_STRESS - after),
    };
    const deltaNote =
      after > before ? `**+${amount} Stress** (${before} → ${after})` : `Stress already at max (${after}/${MAX_STRESS})`;
    logs.push(`- **${member.name}** — ${reason}: ${deltaNote}`);
  };

  const applyDamage = (idx: number, damage: number, reason: string) => {
    if (damage <= 0) return;
    const member = crew[idx];
    if (isCrewDead(member)) return;
    const currentHp = member.health ?? 14;
    const nextHp = Math.max(0, currentHp - damage);
    crew[idx] = {
      ...member,
      health: nextHp,
    };
    logs.push(`- **${member.name}** — ${reason}: **-${damage} HP** (${currentHp} → ${nextHp})`);
  };

  const applySaveFailureCrewEffects = (failedIdx: number, checkKind: CheckKind) => {
    const failedMember = crew[failedIdx];

    // 1. Scientist Trauma Response: failed Sanity Save -> all close friendly crew gain +1 Stress
    const isScientist =
      failedMember.role === 'SCIENTIST' || failedMember.role === 'SCIENCE_OFFICER';
    if (isScientist && (checkKind === 'sanity_save' || checkKind === 'shore_leave_sanity')) {
      for (let otherIdx = 0; otherIdx < crew.length; otherIdx++) {
        if (otherIdx === failedIdx || isCrewDead(crew[otherIdx])) continue;
        grantStress(
          otherIdx,
          1,
          `Scientist Trauma Response (${failedMember.name} failed ${formatCheckKindLabel(checkKind)})`,
        );
      }
    }

    // 2. Deflated Condition: crewmembers with Deflated gain +1 Stress whenever a close crewmember fails a Save
    if (isSaveCheckKind(checkKind)) {
      for (let otherIdx = 0; otherIdx < crew.length; otherIdx++) {
        if (otherIdx === failedIdx || isCrewDead(crew[otherIdx])) continue;
        if (hasCondition(crew[otherIdx], 'Deflated')) {
          grantStress(
            otherIdx,
            1,
            `Deflated Condition (${failedMember.name} failed ${formatCheckKindLabel(checkKind)})`,
          );
        }
      }
    }
  };

  const enqueuePanic = (idx: number, trigger: PanicTriggerKind, reason: string) => {
    if (isCrewDead(crew[idx])) return;
    // Avoid queueing duplicate panic checks for someone who already panicked on this turn
    if (panickedIds.has(crew[idx].id)) return;
    if (pendingPanicQueue.some((p) => p.idx === idx)) return;
    pendingPanicQueue.push({ idx, trigger, reason });
  };

  // Phase 0: Mark any newly deceased crewmembers first so they don't receive Stress/Panic
  // and automatically queue Panic Checks for all surviving witnesses!
  for (const event of events) {
    if (event.type !== 'crew_death') continue;
    const targets = resolveTargetCrewIndices(crew, event.crew, { includeDead: false });
    for (const deadIdx of targets) {
      const deceased = crew[deadIdx];
      crew[deadIdx] = addCondition(
        {
          ...deceased,
          isDead: true,
          health: 0,
        },
        'Deceased',
      );
      const deathReason = event.reason || `${deceased.name} died`;
      logs.push(`- **${deceased.name}** — **KIA / DECEASED** (${deathReason})`);

      // All surviving crewmembers who witnessed the death must roll a Panic Check
      for (let survivorIdx = 0; survivorIdx < crew.length; survivorIdx++) {
        if (survivorIdx === deadIdx || isCrewDead(crew[survivorIdx])) continue;
        enqueuePanic(
          survivorIdx,
          'crew_death',
          `Witnessing crewmember death (${deceased.name})`,
        );
      }
    }
  }

  // Phase 1: Process direct Stress & Panic triggers
  for (const event of events) {
    if (event.type === 'failed_check') {
      const targets = resolveTargetCrewIndices(crew, event.crew);
      const kind = event.checkKind || 'stat';
      for (const idx of targets) {
        const label = event.reason || `Failed ${formatCheckKindLabel(kind)}`;
        grantStress(idx, 1, label);

        if (kind === 'exhaustion_body_save') {
          applyDamage(idx, 1, 'Exhaustion (Failed Body Save after 12+ hrs)');
        }

        applySaveFailureCrewEffects(idx, kind);

        if (event.critical) {
          const panicTrig: PanicTriggerKind =
            kind === 'shore_leave_sanity' ? 'shore_leave_crit_fail' : 'critical_failure';
          enqueuePanic(idx, panicTrig, `${label} (Critical Failure)`);
        }
      }
      continue;
    }

    if (event.type === 'horror_stress') {
      const targets = resolveTargetCrewIndices(crew, event.crew);
      const amount = event.amount ?? 1;
      const label = event.reason || 'Witnessed / interacted with horror';
      for (const idx of targets) {
        grantStress(idx, amount, label);
      }
      continue;
    }

    if (event.type === 'pet_event') {
      const targets = resolveTargetCrewIndices(crew, event.crew);
      const petKind = event.petKind || 'organic';
      for (const idx of targets) {
        const label =
          event.reason ||
          (event.severity === 'lost'
            ? `${petKind === 'organic' ? 'Organic' : 'Synthetic'} pet killed/destroyed`
            : `${petKind === 'organic' ? 'Organic' : 'Synthetic'} pet damaged`);
        grantStress(idx, 1, label);

        if (event.severity === 'lost' && petKind === 'organic') {
          enqueuePanic(idx, 'organic_pet_loss', label);
        }
      }
      continue;
    }

    if (event.type === 'panic_trigger') {
      const targets = resolveTargetCrewIndices(crew, event.crew);
      const label = event.reason || formatPanicTriggerLabel(event.trigger);
      for (const idx of targets) {
        enqueuePanic(idx, event.trigger, label);
      }
    }
  }

  // Phase 2: Resolve Panic Check queue & cascades (Android Trauma Response, Panic Table Stress, Multiple Panics)
  while (pendingPanicQueue.length > 0) {
    const next = pendingPanicQueue.shift()!;
    const member = crew[next.idx];
    if (panickedIds.has(member.id)) continue;

    const currentStress = member.stress;
    const roll = rng.rollD20();
    const panics = roll <= currentStress;
    const triggerLabel = next.reason || formatPanicTriggerLabel(next.trigger);

    if (!panics) {
      logs.push(
        `- **${member.name}** — **PANIC CHECK REQUIRED** (${triggerLabel}): rolled \`1d20\` = **${roll}** vs Stress **${currentStress}** → **COMPOSED**`,
      );
      continue;
    }

    // Crewmember PANICS!
    panickedIds.add(member.id);
    const effect = lookupPanicEffect(roll);

    if (effect.conditionToAdd) {
      crew[next.idx] = addCondition(crew[next.idx], effect.conditionToAdd);
    }
    if (effect.triggersBreakdown) {
      crew[next.idx] = applyBreakdown(crew[next.idx]);
    }

    logs.push(
      `- **${member.name}** — **PANIC CHECK REQUIRED** (${triggerLabel}): rolled \`1d20\` = **${roll}** vs Stress **${currentStress}** → **PANIC!** Effect: **${effect.name}** (*${effect.description}*)`,
    );

    // Apply Panic Table Stress side effects (Jumpy, Suspicious, Scream, Rage, etc.)
    if (effect.selfStressDelta) {
      grantStress(next.idx, effect.selfStressDelta, `Panic Effect (${effect.name})`);
    }
    if (effect.nearbyStressDelta) {
      for (let otherIdx = 0; otherIdx < crew.length; otherIdx++) {
        if (otherIdx === next.idx || isCrewDead(crew[otherIdx])) continue;
        grantStress(
          otherIdx,
          effect.nearbyStressDelta,
          `Nearby Crew Panic (${member.name}: ${effect.name})`,
        );
      }
    }

    // Android Trauma Response: when an Android panics, every close friendly crewmember
    // must make a Fear Save at Disadvantage (roll d100 twice, take the higher/worse roll vs PSYCH)
    if (member.role === 'ANDROID') {
      for (let otherIdx = 0; otherIdx < crew.length; otherIdx++) {
        if (otherIdx === next.idx || isCrewDead(crew[otherIdx])) continue;
        const ally = crew[otherIdx];
        const target = normalizeStatToD100(ally.stats.PSYCH);
        const r1 = rng.rollD100();
        const r2 = rng.rollD100();
        const worse = Math.max(r1, r2);
        const isDoubles = isD100Double(worse);
        const success = worse === 0 ? true : worse === 99 ? false : worse < target;

        if (success) {
          logs.push(
            `  * **${ally.name}** — Android Trauma Response (**Fear Save at Disadvantage**): rolled \`${formatD100(r1)}\` / \`${formatD100(r2)}\` (worse: **${formatD100(worse)}**) vs PSY **${target}** → **Success**`,
          );
        } else {
          const outcomeText = isDoubles ? '**Critical Failure**' : '**Failure**';
          logs.push(
            `  * **${ally.name}** — Android Trauma Response (**Fear Save at Disadvantage**): rolled \`${formatD100(r1)}\` / \`${formatD100(r2)}\` (worse: **${formatD100(worse)}**) vs PSY **${target}** → ${outcomeText}`,
          );
          grantStress(otherIdx, 1, `Failed Fear Save (${member.name} Android Panic)`);
          applySaveFailureCrewEffects(otherIdx, 'fear_save');
          if (isDoubles) {
            enqueuePanic(
              otherIdx,
              'android_panic_fear_save_crit',
              `Critical Failure on Fear Save (${member.name} Android Panic)`,
            );
          }
        }
      }
    }

    // Multiple Panics Cascade: witnessing > 1 crewmember panic simultaneously forces
    // remaining non-panicking crewmembers to roll a Panic Check
    if (panickedIds.size >= 2 && !multiplePanicCascadeFired) {
      multiplePanicCascadeFired = true;
      for (let otherIdx = 0; otherIdx < crew.length; otherIdx++) {
        if (panickedIds.has(crew[otherIdx].id) || isCrewDead(crew[otherIdx])) continue;
        enqueuePanic(
          otherIdx,
          'multiple_panics',
          `Witnessing multiple crewmembers panicking (${panickedIds.size} panicked)`,
        );
      }
    }
  }

  const formattedBlock =
    logs.length > 0
      ? `\n\n---\n**STRESS & PANIC RESOLUTION**\n${logs.join('\n')}`
      : '';

  return {
    updatedCrew: crew,
    logs,
    formattedBlock,
    hasChanges: logs.length > 0,
  };
}

/**
 * Extract newly discovered, deduplicated clues from `clue_discovered` events.
 */
export function extractNewCluesFromEvents(
  events: readonly WardenStressPanicEvent[],
  existingClues: readonly string[] = [],
): string[] {
  const seen = new Set(existingClues.map((c) => c.trim().toLowerCase()));
  const added: string[] = [];
  for (const ev of events) {
    if (ev.type !== 'clue_discovered') continue;
    const cleaned = ev.clue.trim();
    const key = cleaned.toLowerCase();
    if (!cleaned || seen.has(key)) continue;
    seen.add(key);
    added.push(cleaned);
  }
  return added;
}

/**
 * Full turn post-processor for Warden transmissions:
 * 1. Extracts & strips hidden `<!--WARDEN_EVENTS:...-->` tags.
 * 2. Runs deterministic fallback detection on failed check blocks in prose.
 * 3. Resolves all Stress gains, Panic Checks, and Mothership 1e trauma cascades.
 * 4. Appends formatted notifications directly into the narration.
 */
export function processWardenStressAndPanic(
  rawResponse: string,
  crew: CrewMember[],
  options: { skipCheckFallback?: boolean; rng?: StressPanicRng } = {},
): {
  text: string;
  updatedCrew: CrewMember[];
  hasChanges: boolean;
  logs: string[];
} {
  const { cleanText, events: structuredEvents } = extractWardenEvents(rawResponse);
  const fallbackEvents = options.skipCheckFallback
    ? []
    : detectFallbackEventsFromText(cleanText, crew, structuredEvents);

  const combinedEvents = [...structuredEvents, ...fallbackEvents];
  const resolution = resolveStressAndPanicEvents(crew, combinedEvents, options.rng);

  return {
    text: resolution.hasChanges ? `${cleanText}${resolution.formattedBlock}` : cleanText,
    updatedCrew: resolution.updatedCrew,
    hasChanges: resolution.hasChanges,
    logs: resolution.logs,
  };
}
