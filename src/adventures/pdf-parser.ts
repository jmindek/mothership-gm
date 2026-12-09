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
    const pageText = textContent.items
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((item: any) => item.str)
      .join(' ');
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
