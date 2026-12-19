import { describe, it, expect } from 'vitest';
import { chunkDocumentText } from './chunker';

describe('RAG structure-aware chunker', () => {
  it('preserves PDF page markers, headings, and anthology scenario IDs', () => {
    const raw = [
      '--- [PAGE 1] ---',
      'SCENARIO 1 SCENARIO 2 SCENARIO 3 SCENARIO 4',
      'Scenario 1: Distress Signals',
      'GRETA BASE OVERVIEW',
      'Greta Base is a terraforming outpost on Samsa VI. Communications went dead 48 hours ago.',
      '--- [PAGE 14] ---',
      'Scenario 2: Reactor Complex',
      'TURBINE HALL',
      'The reactor core hums beneath layers of organic webbing. Carc drones patrol the catwalks.',
    ].join('\n');

    const chunks = chunkDocumentText('doc-abg', raw, { targetChars: 350, overlapChars: 40 });
    expect(chunks.length).toBeGreaterThanOrEqual(2);

    const p1 = chunks.find((c) => c.page === 1);
    const p14 = chunks.find((c) => c.page === 14);
    expect(p1).toBeDefined();
    expect(p1?.scenarioId).toBe('scenario-1');
    expect(p1?.text).toContain('Greta Base');

    expect(p14).toBeDefined();
    expect(p14?.scenarioId).toBe('scenario-2');
    expect(p14?.text).toContain('Carc drones');
  });

  it('tracks Markdown headings and splits long paragraphs with overlap', () => {
    const longPara = Array.from(
      { length: 25 },
      (_, i) => `Sentence ${i + 1} describes bulkhead compartment ${i + 1}A in detail.`,
    ).join(' ');
    const md = `# Shipbreaker Protocols\n\n${longPara}\n\n## Reactor Safety\n\nAlways vent coolant before opening valve 4B.`;

    const chunks = chunkDocumentText('doc-lore', md, { targetChars: 300, overlapChars: 60 });
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks[0].heading).toBe('Shipbreaker Protocols');

    const reactorChunk = chunks.find((c) => c.text.includes('valve 4B'));
    expect(reactorChunk?.heading).toBe('Reactor Safety');
    expect(reactorChunk?.tokenEstimate).toBeGreaterThan(0);
  });
});
