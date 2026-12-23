import * as pdfjsLib from 'pdfjs-dist';
import pdfWorker from 'pdfjs-dist/build/pdf.worker.mjs?url';
import { extractAdventureFromPdf } from './loader';
import { hasPdfMagicHeader, sha256BufferHex } from './pdf-utils';
import type { Adventure, AdventureSource } from '../types';

export { hasPdfMagicHeader, sha256BufferHex };

// Ensure worker is configured locally (matches CSP worker-src 'self')
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorker;

export interface PdfParseProgress {
  current: number;
  total: number;
}

export interface PdfSourceInput {
  provider: AdventureSource['provider'];
  fileName: string;
  fileId?: string;
  modifiedTime?: string;
}

/**
 * Parse a PDF ArrayBuffer (from local disk or Google Drive) into an Adventure
 * with attached provenance metadata.
 */
export async function parsePdfAdventure(
  buffer: ArrayBuffer,
  sourceMeta: PdfSourceInput,
  onProgress?: (progress: PdfParseProgress) => void,
): Promise<{ adventure: Adventure; pageCount: number }> {
  if (buffer.byteLength === 0 || !hasPdfMagicHeader(buffer)) {
    throw new Error('Invalid PDF file: missing %PDF- header.');
  }

  // Hash before pdfjs-dist transfers/detaches the underlying ArrayBuffer
  const sha256 = await sha256BufferHex(buffer);
  const dataCopy = new Uint8Array(buffer.slice(0));

  const pdf = await pdfjsLib.getDocument({ data: dataCopy }).promise;
  const totalPages = pdf.numPages;

  let fullText = '';
  for (let i = 1; i <= totalPages; i++) {
    onProgress?.({ current: i, total: totalPages });
    const page = await pdf.getPage(i);
    const textContent = await page.getTextContent();
    let pageText = '';
    let prevY: number | null = null;
    for (const rawItem of textContent.items) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const item = rawItem as any;
      const str = typeof item.str === 'string' ? item.str : '';
      if (!str && !item.hasEOL) continue;

      const y = Array.isArray(item.transform) && typeof item.transform[5] === 'number'
        ? item.transform[5]
        : null;

      if (prevY !== null && y !== null && Math.abs(y - prevY) > 4) {
        // Large vertical jump indicates a new paragraph/section; smaller jump is a normal line break
        const sep = Math.abs(y - prevY) > 18 ? '\n\n' : '\n';
        pageText += sep;
      } else if (pageText.length > 0 && !pageText.endsWith('\n') && !pageText.endsWith(' ') && str && !str.startsWith(' ')) {
        pageText += ' ';
      }

      pageText += str;
      if (item.hasEOL) {
        pageText += '\n';
      }
      if (y !== null) {
        prevY = y;
      }
    }
    fullText += `\n--- [PAGE ${i}] ---\n` + pageText;
  }

  const adventure = extractAdventureFromPdf(fullText, sourceMeta.fileName, totalPages);
  adventure.source = {
    provider: sourceMeta.provider,
    fileId: sourceMeta.fileId,
    fileName: sourceMeta.fileName,
    modifiedTime: sourceMeta.modifiedTime,
    sha256,
    pageCount: totalPages,
  };

  return { adventure, pageCount: totalPages };
}
