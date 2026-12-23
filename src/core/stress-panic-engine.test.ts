import { describe, it, expect } from 'vitest';
import { PREGEN_CREW } from './crew-generator';
import {
  extractWardenEvents,
  processWardenStressAndPanic,
  resolveStressAndPanicEvents,
  type StressPanicRng,
} from './stress-panic-engine';
import type { CrewMember } from '../types';

function makeCrew(): CrewMember[] {
  return PREGEN_CREW.map((c) => ({
    ...c,
    stats: { ...c.stats },
    skills: { ...c.skills },
    conditions: [],
  }));
}

function makeSequenceRng(d20Seq: number[], d100Seq: number[] = []): StressPanicRng {
  let i20 = 0;
  let i100 = 0;
  return {
    rollD20: () => d20Seq[Math.min(i20++, d20Seq.length - 1)] ?? 20,
    rollD100: () => d100Seq[Math.min(i100++, d100Seq.length - 1)] ?? 50,
  };
}

describe('Automatic Mothership 1e Stress & Panic Engine', () => {
  it('automatically adds +1 Stress on a failed Stat Check via fallback parser even without WARDEN_EVENTS tag', () => {
    const crew = makeCrew();
    const raw = [
      '**COMPUTERS/PERCEPTION CHECK (UNIT 7-K)**',
      '**Roll:** 87',
      '**Target:** 45 (PSY 35 + PER +10)',
      '**Outcome:** **Failure**',
      '',
      'Sensor static obscures the bay feed.',
    ].join('\n');

    const res = processWardenStressAndPanic(raw, crew);
    expect(res.hasChanges).toBe(true);
    const unit7k = res.updatedCrew.find((c) => c.name === 'Unit 7-K')!;
    expect(unit7k.stress).toBe(1); // 0 -> 1
    expect(res.text).toContain('**STRESS & PANIC RESOLUTION**');
    expect(res.text).toContain('**Unit 7-K**');
    expect(res.text).toContain('+1 Stress');
    expect(res.text).not.toContain('PANIC CHECK REQUIRED'); // normal fail = Stress only, no Panic
  });

  it('triggers Scientist Trauma Response (+1 Stress to close crew) and Deflated Condition (+1 Stress on ally failed Save)', () => {
    const crew = makeCrew();
    // Give Cole the Deflated condition
    crew[3].conditions = ['Deflated'];

    const res = resolveStressAndPanicEvents(
      crew,
      [
        {
          type: 'failed_check',
          crew: 'Dr. Aris',
          checkKind: 'sanity_save',
          critical: false,
          reason: 'Failed Sanity Save confronting the specimen',
        },
      ],
      makeSequenceRng([20]),
    );

    const aris = res.updatedCrew.find((c) => c.name === 'Dr. Aris')!;
    const vance = res.updatedCrew.find((c) => c.name === 'Sgt. Vance')!;
    const unit7k = res.updatedCrew.find((c) => c.name === 'Unit 7-K')!;
    const cole = res.updatedCrew.find((c) => c.name === 'Cole')!;

    expect(aris.stress).toBe(3); // 2 -> 3 (failed Sanity Save)
    expect(vance.stress).toBe(3); // 2 -> 3 (Scientist Trauma Response)
    expect(unit7k.stress).toBe(1); // 0 -> 1 (Scientist Trauma Response)
    expect(cole.stress).toBe(4); // 2 -> 3 (Scientist) -> 4 (Deflated condition!)
    expect(res.formattedBlock).toContain('Scientist Trauma Response');
    expect(res.formattedBlock).toContain('Deflated Condition');
  });

  it('triggers Panic Check on Critical Failure and applies Panic Table stress/conditions (Jumpy/Suspicious/Deflated/Rage)', () => {
    const crew = makeCrew();
    crew[0].stress = 5; // Sgt. Vance

    // Critical Failure -> Stress 5->6, Panic Check rolls 3 (<= 6) -> Jumpy (+1 Stress -> 7, condition 'Jumpy')
    const res = resolveStressAndPanicEvents(
      crew,
      [
        {
          type: 'failed_check',
          crew: 'Sgt. Vance',
          checkKind: 'stat',
          critical: true,
          reason: 'Critical Failure firing Pulse Rifle (99)',
        },
      ],
      makeSequenceRng([3]),
    );

    const vance = res.updatedCrew.find((c) => c.name === 'Sgt. Vance')!;
    expect(vance.stress).toBe(7); // 5 + 1 (fail) + 1 (Jumpy)
    expect(vance.conditions).toContain('Jumpy');
    expect(res.formattedBlock).toContain('PANIC CHECK REQUIRED');
    expect(res.formattedBlock).toContain('Jumpy');
  });

  it('triggers Android Trauma Response (Fear Save at Disadvantage for all close crew) and Multiple Panics cascade', () => {
    const crew = makeCrew();
    crew[2].stress = 12; // Unit 7-K (ANDROID)
    crew[0].stress = 5; // Sgt. Vance (PSY 35)
    crew[1].stress = 5; // Dr. Aris (PSY 40)
    crew[3].stress = 5; // Cole (PSY 40)

    // Sequence:
    // 1. Unit 7-K Panic Check rolls 11 (<= 12) -> Suspicious (+1 Stress to all close crew: Vance 6, Aris 6, Cole 6)
    // 2. Android Trauma Response Fear Saves at Disadvantage (takes higher/worse of 2 d100 rolls):
    //    - Sgt. Vance (PSY 35): rolls 12 and 66 -> worse=66 (DOUBLES >= 35 -> CRITICAL FAILURE! +1 Stress->7, enqueues Panic!)
    //    - Dr. Aris (PSY 40): rolls 10 and 25 -> worse=25 (< 40 -> Success)
    //    - Cole (PSY 40): rolls 15 and 52 -> worse=52 (>= 40 -> Failure, +1 Stress->7)
    // 3. Sgt. Vance's queued Panic Check rolls 4 (<= 7) -> Overwhelmed (2nd crewmember panicking!)
    // 4. Multiple Panics Cascade triggers Panic Checks for remaining non-panicking crew (Aris & Cole):
    //    - Dr. Aris rolls 18 (> 6) -> COMPOSED
    //    - Cole rolls 19 (> 7) -> COMPOSED
    const res = resolveStressAndPanicEvents(
      crew,
      [
        {
          type: 'panic_trigger',
          crew: 'Unit 7-K',
          trigger: 'horrific_encounter',
          reason: 'First sight of the Carc Queen',
        },
      ],
      makeSequenceRng([11, 4, 18, 19], [12, 66, 10, 25, 15, 52]),
    );

    const vance = res.updatedCrew.find((c) => c.name === 'Sgt. Vance')!;
    const aris = res.updatedCrew.find((c) => c.name === 'Dr. Aris')!;
    const unit7k = res.updatedCrew.find((c) => c.name === 'Unit 7-K')!;
    const cole = res.updatedCrew.find((c) => c.name === 'Cole')!;

    expect(unit7k.conditions).toContain('Suspicious');
    expect(vance.stress).toBe(7); // 5 + 1 (Suspicious) + 1 (Failed Fear Save)
    expect(vance.conditions).toContain('Overwhelmed');
    expect(aris.stress).toBe(6); // 5 + 1 (Suspicious); passed Fear Save & composed on Multiple Panics
    expect(cole.stress).toBe(7); // 5 + 1 (Suspicious) + 1 (Failed Fear Save); composed on Multiple Panics

    expect(res.formattedBlock).toContain('Android Trauma Response');
    expect(res.formattedBlock).toContain('Fear Save at Disadvantage');
    expect(res.formattedBlock).toContain('Witnessing multiple crewmembers panicking');
  });

  it('handles Exhaustion (+1 Stress & -1 HP), Horror Stress, Rest Save, Shore Leave, Pet events, and Ship Critical Failure', () => {
    const crew = makeCrew();
    crew[3].stress = 3; // Cole
    crew[3].health = 14;

    const raw =
      'The reactor groans and fails catastrophically.\n' +
      '<!--WARDEN_EVENTS:{"events":[' +
      '{"type":"failed_check","crew":"Cole","checkKind":"exhaustion_body_save","critical":false,"reason":"12+ hrs continuous EVA"},' +
      '{"type":"failed_check","crew":"Sgt. Vance","checkKind":"rest_save","critical":false,"reason":"Failed Rest Save"},' +
      '{"type":"failed_check","crew":"Dr. Aris","checkKind":"shore_leave_sanity","critical":true,"reason":"Failed Shore Leave Sanity Save"},' +
      '{"type":"horror_stress","crew":"Unit 7-K","amount":1,"reason":"Witnessed hive wall"},' +
      '{"type":"pet_event","crew":"Cole","petKind":"organic","severity":"lost","reason":"Ship cat killed"},' +
      '{"type":"pet_event","crew":"Unit 7-K","petKind":"synthetic","severity":"damaged","reason":"Drone damaged"}' +
      ']}-->';

    const { cleanText, events } = extractWardenEvents(raw);
    expect(cleanText).toBe('The reactor groans and fails catastrophically.');
    expect(events).toHaveLength(6);

    const res = processWardenStressAndPanic(raw, crew, {
      skipCheckFallback: true,
      rng: makeSequenceRng([20, 20]), // both Aris (Shore Leave crit) & Cole (organic pet loss) stay composed
    });

    const cole = res.updatedCrew.find((c) => c.name === 'Cole')!;
    const vance = res.updatedCrew.find((c) => c.name === 'Sgt. Vance')!;
    const aris = res.updatedCrew.find((c) => c.name === 'Dr. Aris')!;
    const unit7k = res.updatedCrew.find((c) => c.name === 'Unit 7-K')!;

    // Cole: 3 + 1 (exhaustion) + 1 (Aris scientist failed shore leave sanity save) + 1 (pet loss) = 6; HP 14 -> 13
    expect(cole.stress).toBe(6);
    expect(cole.health).toBe(13);
    // Vance: 2 + 1 (rest save fail) + 1 (Aris scientist failed sanity save) = 4
    expect(vance.stress).toBe(4);
    // Aris: 2 + 1 (shore leave sanity fail) = 3; rolled Panic Check
    expect(aris.stress).toBe(3);
    // Unit 7-K: 0 + 1 (Aris scientist failed sanity save) + 1 (horror) + 1 (synthetic pet damaged) = 3
    expect(unit7k.stress).toBe(3);

    expect(res.text).toContain('-1 HP');
    expect(res.text).toContain('Ship cat killed');
    expect(res.text).toContain('PANIC CHECK REQUIRED');

    // Ship Critical Failure forces ALL crew on board to make a Panic Check
    const shipCrit = resolveStressAndPanicEvents(
      crew,
      [{ type: 'panic_trigger', crew: 'ALL', trigger: 'ship_critical_failure', reason: 'Hull Breach Crit Fail' }],
      makeSequenceRng([20, 20, 20, 20]),
    );
    expect(shipCrit.logs).toHaveLength(4);
    expect(shipCrit.logs.every((l) => l.includes('PANIC CHECK REQUIRED'))).toBe(true);
  });

  it('salvages truncated/spaced WARDEN_EVENTS tags, marks deceased crew KIA, and auto-rolls Panic Checks for all 3 surviving witnesses', () => {
    const crew = makeCrew();
    const exactPlaytestTranscript = [
      'The Android pulls until his joints creak, but Aris remains stuck in the mud, his head lolling back, eyes open and glassy. The carcinid is gone. The grenade is lost in the pit. Dr. Aris is dead.',
      '',
      'The sight of the creature emerging from the marine\'s body, the blood, and the subsequent loss of your colleague hangs heavy in the air. The horror of the encounter settles over the squad.',
      '',
      'The pit is silent. The carcinid has fled. You are left with a dead scientist and a hole in the ground.',
      '',
      '<! --WARDEN_EVENTS:{"events":[{"type":"horror_stress","crew":"Sgt. Vance","amount":1,"reason":"Witnessed carcinid emergence and death of Dr. Aris"},{"type":"horror_stress","crew":"Cole","amount":1,"reason":"Witnessed carcinid emergence and death of Dr. Aris"},{"type":"horror_stress","crew":"Unit 7-K","amount',
    ].join('\n');

    // Vance rolls 2 (<= 3 -> PANIC!), Cole rolls 18 (> 3 -> COMPOSED), Unit 7-K rolls 15 (> 1 -> COMPOSED)
    const res = processWardenStressAndPanic(exactPlaytestTranscript, crew, {
      rng: makeSequenceRng([2, 18, 15]),
    });

    // 1. Raw truncated tag MUST be completely stripped
    expect(res.text).not.toContain('WARDEN_EVENTS');
    expect(res.text).not.toContain('<! --');

    // 2. Dr. Aris MUST be marked KIA / Deceased and NOT gain Stress or roll Panic
    const aris = res.updatedCrew.find((c) => c.name === 'Dr. Aris')!;
    expect(aris.isDead).toBe(true);
    expect(aris.health).toBe(0);
    expect(aris.conditions).toContain('Deceased');
    expect(res.text).toContain('**Dr. Aris** — **KIA / DECEASED**');

    // 3. All 3 surviving witnesses gain horror stress (including salvaged Vance/Cole + topped-up Unit 7-K)
    //    AND all 3 automatically roll 1d20 Panic Checks for witnessing Dr. Aris die!
    const vance = res.updatedCrew.find((c) => c.name === 'Sgt. Vance')!;
    const cole = res.updatedCrew.find((c) => c.name === 'Cole')!;
    const unit7k = res.updatedCrew.find((c) => c.name === 'Unit 7-K')!;

    expect(vance.stress).toBe(4); // 2 + 1 (horror) + 1 (Nervous from Panic roll 2)
    expect(cole.stress).toBe(3); // 2 + 1 (horror)
    expect(unit7k.stress).toBe(1); // 0 + 1 (horror topped up after truncation)

    expect(res.text).toContain('**Sgt. Vance** — **PANIC CHECK REQUIRED** (Witnessing crewmember death (Dr. Aris))');
    expect(res.text).toContain('**Cole** — **PANIC CHECK REQUIRED** (Witnessing crewmember death (Dr. Aris))');
    expect(res.text).toContain('**Unit 7-K** — **PANIC CHECK REQUIRED** (Witnessing crewmember death (Dr. Aris))');

    // 4. Subsequent turn mentioning "Dr. Aris is dead" must NOT re-trigger crew_death
    const nextTurn = processWardenStressAndPanic(
      'You glance back at where Dr. Aris is dead in the mud and check the bulkhead.',
      res.updatedCrew,
      { rng: makeSequenceRng([1, 1, 1]) },
    );
    expect(nextTurn.hasChanges).toBe(false);
  });
});
