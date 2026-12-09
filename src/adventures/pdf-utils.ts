/**
 * Pure PDF binary inspection and hashing utilities (no pdfjs-dist / DOM worker dependency).
 */

/**
 * Verify the binary buffer contains the standard PDF magic header (%PDF-)
 * within the first 1024 bytes per the PDF specification.
 */
export function hasPdfMagicHeader(buffer: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 1024));
  // %PDF- = [0x25, 0x50, 0x44, 0x46, 0x2D]
  for (let i = 0; i <= bytes.length - 5; i++) {
    if (
      bytes[i] === 0x25 &&
      bytes[i + 1] === 0x50 &&
      bytes[i + 2] === 0x44 &&
      bytes[i + 3] === 0x46 &&
      bytes[i + 4] === 0x2d
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Compute SHA-256 hex digest of an ArrayBuffer for stable document identity
 * (reusable by future Mission RAG vector indexing without re-embedding).
 */
export async function sha256BufferHex(buffer: ArrayBuffer): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
