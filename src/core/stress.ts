import type { CrewMember, StressCheckResult } from '../types';
import { rollStress } from './dice';

// ─── Stress Management ───────────────────────────────────────────────────────

export const MAX_STRESS = 20;

/**
 * Add stress to a crew member (Mothership 1e cap: 20).
 * Returns updated crew member and an optional stress check result.
 */
export function addStress(
  crew: CrewMember,
  amount: number,
): { crew: CrewMember; stressCheck?: StressCheckResult } {
  const newStress = Math.min(MAX_STRESS, crew.stress + amount);
  const updated = { ...crew, stress: newStress, sanity: Math.max(0, MAX_STRESS - newStress) };

  // Trigger stress check when stress increases
  const stressCheck = rollStress(newStress);

  if (stressCheck.breakdown) {
    return {
      crew: applyBreakdown(updated),
      stressCheck,
    };
  }

  return { crew: updated, stressCheck };
}

/**
 * Reduce stress through downtime or medical treatment.
 */
export function reduceStress(crew: CrewMember, amount: number): CrewMember {
  return {
    ...crew,
    stress: Math.max(0, crew.stress - amount),
  };
}

/**
 * Apply breakdown consequences: lose 1 stat point, gain compulsion.
 */
export function applyBreakdown(crew: CrewMember): CrewMember {
  // Find lowest stat to reduce
  const stats = Object.entries(crew.stats) as [keyof typeof crew.stats, number][];
  const lowestStat = stats.reduce<{ name: keyof typeof crew.stats; value: number }>(
    (min, [name, value]) => (value < min.value ? { name, value } : min),
    { name: stats[0][0], value: stats[0][1] }
  );

  // Generate compulsion based on psych level
  const compulsions = [
    'Paranoia',
    'Hallucinations',
    'Isolation',
    'Rage',
    'Apathy',
    'Obsession',
  ];
  const compulsion = compulsions[Math.floor(Math.random() * compulsions.length)];

  const currentVal = crew.stats[lowestStat.name];
  const penalty = currentVal > 5 ? 5 : 1;

  return {
    ...crew,
    isBreakdown: true,
    compulsion,
    stats: {
      ...crew.stats,
      [lowestStat.name]: Math.max(0, currentVal - penalty),
    },
  };
}

/**
 * Resolve breakdown: crew member recovers after downtime.
 */
export function resolveBreakdown(crew: CrewMember): CrewMember {
  return {
    ...crew,
    isBreakdown: false,
    compulsion: undefined,
    stress: Math.max(0, crew.stress - 3),
  };
}
