import { describe, it, expect } from 'vitest';
import { reduceStress, addStress, applyBreakdown, resolveBreakdown } from './stress';
import {
  rollStress,
  rollSkill,
  evaluateSkillRoll,
  createDeterministicRollContext,
  formatDeterministicRollDirective,
  enforceRollCritGuard,
} from './dice';
import { PREGEN_CREW } from './crew-generator';

describe('Stress & Panic Mechanics', () => {
  it('should reduce stress appropriately without going below 0', () => {
    const freshMember = { ...PREGEN_CREW[0], stress: 5 };
    const reduced = reduceStress(freshMember, 2);
    expect(reduced.stress).toBe(3);

    // Test reducing down to floor from a fresh high-stress state
    const highStressMember = { ...PREGEN_CREW[0], stress: 5 };
    const clearedToZero = reduceStress(highStressMember, 10);
    expect(clearedToZero.stress).toBe(0);
  });

  it('should add stress up to Mothership 1e maximum of 20 and return updated crew', () => {
    const member = { ...PREGEN_CREW[0], stress: 18 };
    const result = addStress(member, 5);
    expect(result.crew.stress).toBe(20);
  });

  it('should evaluate rollStress (1d20 Panic Check) against stress level', () => {
    const check = rollStress(5);
    expect(check.roll).toBeGreaterThanOrEqual(1);
    expect(check.roll).toBeLessThanOrEqual(20);
    expect(check.breakdown).toBe(check.roll <= 5);
  });

  it('should resolve Mothership 1e d100 skill rolls strictly under target', () => {
    const result = rollSkill(45, 1); // Stat 45 + Trained (+10) = Target 55
    expect(result.dice).toHaveLength(2);
    expect(result.value).toBeGreaterThanOrEqual(0);
    expect(result.value).toBeLessThanOrEqual(99);
    expect(result.targetNumber).toBe(55);
    expect(typeof result.success).toBe('boolean');
  });

  it('should trigger criticals ONLY on d100 doubles (00–99) and require roll strictly < target', () => {
    // 47 vs 55 (45 + Trained +10): normal success, NOT critical
    expect(evaluateSkillRoll(47, 45, 1)).toMatchObject({
      value: 47,
      targetNumber: 55,
      success: true,
      critical: false,
    });
    // 33 vs 55: doubles < target -> Critical Success
    expect(evaluateSkillRoll(33, 45, 1)).toMatchObject({
      value: 33,
      targetNumber: 55,
      success: true,
      critical: true,
    });
    // 77 vs 55: doubles >= target -> Critical Failure
    expect(evaluateSkillRoll(77, 45, 1)).toMatchObject({
      value: 77,
      targetNumber: 55,
      success: false,
      critical: true,
    });
    // 55 vs 55: roll-under is STRICTLY under target -> 55 is doubles & >= target -> Critical Failure
    expect(evaluateSkillRoll(55, 45, 1)).toMatchObject({
      value: 55,
      targetNumber: 55,
      success: false,
      critical: true,
    });
    // 00 is always auto Critical Success
    expect(evaluateSkillRoll(0, 25, 0)).toMatchObject({
      value: 0,
      success: true,
      critical: true,
    });
    // 99 is always auto Critical Failure even with Target >= 100
    expect(evaluateSkillRoll(99, 95, 20)).toMatchObject({
      value: 99,
      success: false,
      critical: true,
    });
    // Legacy 0–3 stats auto-normalize (stat 2 -> 45)
    expect(evaluateSkillRoll(40, 2, 0)).toMatchObject({
      stat: 45,
      targetNumber: 45,
      success: true,
      critical: false,
    });
  });

  it('generates authoritative d100 roll directives and guards hallucinated Critical Success outcomes', () => {
    const ctx = createDeterministicRollContext(PREGEN_CREW, 47);
    expect(ctx.isDoubles).toBe(false);
    expect(ctx.formattedRoll).toBe('47');
    const directive = formatDeterministicRollDirective(ctx);
    expect(directive).toContain('d100 Rolled: 47');
    expect(directive).toContain('NOT DOUBLES');
    expect(directive).toContain('NEVER use 2d6');
    expect(directive).toContain('Unit 7-K');

    const hallucinated =
      '**COMPUTERS CHECK (UNIT 7-K)**\n**Result:** 47 vs 65\n**Outcome:** **Critical Success**';
    expect(enforceRollCritGuard(hallucinated, false)).toBe(
      '**COMPUTERS CHECK (UNIT 7-K)**\n**Result:** 47 vs 65\n**Outcome:** **Success**',
    );

    // Even when allowCritical=true (e.g. multi-check turn), an explicit non-double d100 roll MUST still be downgraded
    expect(enforceRollCritGuard(hallucinated, true)).toBe(
      '**COMPUTERS CHECK (UNIT 7-K)**\n**Result:** 47 vs 65\n**Outcome:** **Success**',
    );

    // True doubles (33 < 65) preserve Critical Success when allowCritical=true
    const realDouble =
      '**COMPUTERS CHECK (UNIT 7-K)**\n**Result:** 33 vs 65\n**Outcome:** **Critical Success**';
    expect(enforceRollCritGuard(realDouble, true)).toBe(realDouble);
  });

  it('should apply breakdown and reduce lowest stat deterministically on ties', () => {
    // Both STRENGTH and DEXTERITY are 1 (tied)
    const tiedMember = {
      ...PREGEN_CREW[0],
      stats: { STRENGTH: 1 as const, DEXTERITY: 1 as const, INTELLIGENCE: 2 as const, PSYCH: 2 as const },
      isBreakdown: false,
    };

    const broken = applyBreakdown(tiedMember);
    expect(broken.isBreakdown).toBe(true);
    expect(broken.compulsion).toBeDefined();
    // One of the lowest stats should be decremented to 0
    const zeroStats = Object.values(broken.stats).filter((v) => v === 0);
    expect(zeroStats.length).toBeGreaterThanOrEqual(1);
  });

  it('should resolve breakdown during rest, clearing compulsion and reducing stress', () => {
    const brokenMember = {
      ...PREGEN_CREW[0],
      isBreakdown: true,
      compulsion: 'Paranoia',
      stress: 6,
    };

    const recovered = resolveBreakdown(brokenMember);
    expect(recovered.isBreakdown).toBe(false);
    expect(recovered.compulsion).toBeUndefined();
    expect(recovered.stress).toBe(3); // 6 - 3 = 3
  });
});
