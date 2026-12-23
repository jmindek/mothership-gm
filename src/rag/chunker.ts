import type { RagChunk } from './types';

// ─── Structure-Aware TTRPG Document Chunker ──────────────────────────────────
// Preserves PDF page markers (`--- [PAGE N] ---`), Markdown/section headings,
// and Mothership anthology scenario boundaries (`Scenario 1`, `Scenario 2`, ...)
// while avoiding mid-paragraph splits of monster stat blocks or tables.

export interface ChunkOptions {
  targetChars?: number;
  overlapChars?: number;
  minChunkChars?: number;
}

const DEFAULT_TARGET_CHARS = 950;
const DEFAULT_OVERLAP_CHARS = 150;
const DEFAULT_MIN_CHUNK_CHARS = 40;

const PAGE_MARKER_RE = /\n?---\s*\[PAGE\s+(\d+)\]\s*---\n?/gi;
// Match explicit anthology scenario section headers (e.g. "Scenario 1: Distress Signals" or standalone "SCENARIO 2"),
// NOT mid-sentence cross-references like "(see Scenario 2)" or "covered in Scenario 3".
const SCENARIO_EXPLICIT_TITLE_RE =
  /(?:^|\n)\s*Scenario\s+(\d+)\s*[:–-]\s*([A-Za-z0-9'’\s-]{3,48})/i;
const SCENARIO_STANDALONE_LINE_RE = /^\s*SCENARIO\s+(\d+)(?:\s*[:–-]\s*.{2,60})?\s*$/i;
const SCENARIO_INLINE_HEADER_RE =
  /(?<!\b(?:see|in|from|to|of|during|after|before|for|with|and|or)\s)(?<!\()\bScenario\s+(\d+)\s*[:–-]\s*([A-Za-z][A-Za-z0-9'’\s-]{2,42})/i;
const MARKDOWN_HEADING_RE = /^#{1,4}\s+(.{2,80})$/;
const ALLCAPS_HEADING_RE = /^[A-Z0-9][A-Z0-9\s/:'’&().-]{3,55}$/;

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function cleanBlockText(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function detectHeadingInLine(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 85) return undefined;

  const md = trimmed.match(MARKDOWN_HEADING_RE);
  if (md) return md[1].trim();

  // Short uppercase headings common in Mothership booklets (avoid pure numbers/tables)
  if (
    trimmed.length >= 4 &&
    trimmed.length <= 55 &&
    ALLCAPS_HEADING_RE.test(trimmed) &&
    /[A-Z]{3,}/.test(trimmed)
  ) {
    return trimmed;
  }

  return undefined;
}

function detectScenarioId(text: string): string | undefined {
  // Ignore Mothership anthology running tab headers ("SCENARIO 1 SCENARIO 2 SCENARIO 3 SCENARIO 4")
  const cleaned = text.replace(/SCENARIO\s+1\s+SCENARIO\s+2\s+SCENARIO\s+3\s+SCENARIO\s+4/gi, '');

  const explicit = cleaned.match(SCENARIO_EXPLICIT_TITLE_RE);
  if (explicit) return `scenario-${explicit[1]}`;

  for (const line of cleaned.split('\n')) {
    const standalone = line.match(SCENARIO_STANDALONE_LINE_RE);
    if (standalone) return `scenario-${standalone[1]}`;
  }

  // Fallback for flattened single-line PDFs: only match "Scenario N: Title" when not a cross-reference
  const inline = cleaned.match(SCENARIO_INLINE_HEADER_RE);
  if (inline) return `scenario-${inline[1]}`;

  return undefined;
}

interface PageSlice {
  page?: number;
  text: string;
}

function splitIntoPageSlices(rawText: string): PageSlice[] {
  const matches = [...rawText.matchAll(PAGE_MARKER_RE)];
  if (matches.length === 0) {
    return [{ page: undefined, text: rawText }];
  }

  const slices: PageSlice[] = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const pageNum = parseInt(m[1], 10);
    const start = (m.index ?? 0) + m[0].length;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? rawText.length) : rawText.length;
    const content = rawText.slice(start, end).trim();
    if (content) {
      slices.push({ page: Number.isFinite(pageNum) ? pageNum : undefined, text: content });
    }
  }
  return slices;
}

function splitLongParagraph(text: string, maxChars: number, overlapChars: number): string[] {
  if (text.length <= maxChars) return [text];

  const pieces: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let end = Math.min(text.length, cursor + maxChars);
    if (end < text.length) {
      // Prefer breaking on sentence boundary, then newline, then whitespace
      const windowStart = Math.max(cursor + Math.floor(maxChars * 0.55), cursor);
      const slice = text.slice(windowStart, end);
      const sentenceIdx = Math.max(
        slice.lastIndexOf('. '),
        slice.lastIndexOf('! '),
        slice.lastIndexOf('? '),
        slice.lastIndexOf('\n'),
      );
      if (sentenceIdx > 0) {
        end = windowStart + sentenceIdx + 1;
      } else {
        const spaceIdx = slice.lastIndexOf(' ');
        if (spaceIdx > 0) {
          end = windowStart + spaceIdx;
        }
      }
    }

    const piece = text.slice(cursor, end).trim();
    if (piece) pieces.push(piece);
    if (end >= text.length) break;
    cursor = Math.max(end - overlapChars, cursor + 1);
  }
  return pieces;
}

/**
 * Split raw extracted PDF text or Markdown/TXT document into structure-aware RagChunks.
 */
export function chunkDocumentText(
  docId: string,
  rawText: string,
  options: ChunkOptions = {},
): RagChunk[] {
  const targetChars = options.targetChars ?? DEFAULT_TARGET_CHARS;
  const overlapChars = options.overlapChars ?? DEFAULT_OVERLAP_CHARS;
  const minChunkChars = options.minChunkChars ?? DEFAULT_MIN_CHUNK_CHARS;

  const slices = splitIntoPageSlices(rawText);
  const chunks: RagChunk[] = [];

  let currentHeading: string | undefined;
  let currentScenarioId: string | undefined;
  let chunkIndex = 0;

  for (const slice of slices) {
    const cleanedSlice = cleanBlockText(slice.text);
    if (!cleanedSlice) continue;

    // Detect scenario transitions on this page
    const pageScenario = detectScenarioId(cleanedSlice);
    if (pageScenario) {
      currentScenarioId = pageScenario;
    }

    // Split into logical paragraphs (or lines when markdown headings appear)
    const rawLines = cleanedSlice.split('\n');
    const paragraphs: Array<{ text: string; heading?: string; scenarioId?: string }> = [];
    let paraBuf: string[] = [];

    const flushPara = () => {
      const joined = paraBuf.join('\n').trim();
      if (joined) {
        paragraphs.push({
          text: joined,
          heading: currentHeading,
          scenarioId: currentScenarioId,
        });
      }
      paraBuf = [];
    };

    for (const line of rawLines) {
      const trimmed = line.trim();
      if (!trimmed) {
        flushPara();
        continue;
      }

      const lineScenario = detectScenarioId(trimmed);
      if (lineScenario && lineScenario !== currentScenarioId) {
        flushPara();
        currentScenarioId = lineScenario;
      }

      const heading = detectHeadingInLine(trimmed);
      if (heading) {
        flushPara();
        currentHeading = heading;
        paraBuf.push(trimmed);
      } else {
        paraBuf.push(trimmed);
      }
    }
    flushPara();

    // Pack paragraphs into chunks up to targetChars, keeping overlap from previous chunk on same page
    let buffer = '';
    let bufHeading = currentHeading;
    let bufScenario = currentScenarioId;

    const emitChunk = (text: string, heading?: string, scenarioId?: string) => {
      const normalized = text.trim();
      if (!normalized) return;
      if (normalized.length < minChunkChars && chunks.length > 0 && chunks[chunks.length - 1].page === slice.page) {
        // Merge tiny trailing fragment into previous chunk on the same page
        const prev = chunks[chunks.length - 1];
        prev.text = `${prev.text}\n${normalized}`;
        prev.tokenEstimate = estimateTokens(prev.text);
        return;
      }

      chunks.push({
        id: `${docId}:c${chunkIndex}`,
        docId,
        index: chunkIndex,
        text: normalized,
        page: slice.page,
        heading,
        scenarioId,
        tokenEstimate: estimateTokens(normalized),
      });
      chunkIndex++;
    };

    for (const para of paragraphs) {
      if (para.text.length > targetChars) {
        if (buffer) {
          emitChunk(buffer, bufHeading, bufScenario);
          buffer = '';
        }
        const subPieces = splitLongParagraph(para.text, targetChars, overlapChars);
        for (const piece of subPieces) {
          emitChunk(piece, para.heading, para.scenarioId);
        }
        continue;
      }

      if (!buffer) {
        buffer = para.text;
        bufHeading = para.heading;
        bufScenario = para.scenarioId;
        continue;
      }

      if (buffer.length + 2 + para.text.length <= targetChars) {
        buffer = `${buffer}\n\n${para.text}`;
      } else {
        emitChunk(buffer, bufHeading, bufScenario);
        // Carry small tail overlap into the next chunk for continuity
        const tail = overlapChars > 0 ? buffer.slice(Math.max(0, buffer.length - overlapChars)).trim() : '';
        buffer = tail ? `${tail}\n\n${para.text}` : para.text;
        bufHeading = para.heading;
        bufScenario = para.scenarioId;
      }
    }

    if (buffer) {
      emitChunk(buffer, bufHeading, bufScenario);
    }
  }

  return chunks;
}
