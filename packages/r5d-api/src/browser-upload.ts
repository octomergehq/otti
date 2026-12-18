/** Upload bytes travel in bounded RPC messages; no whole-file buffering on the server. */
export const BROWSER_UPLOAD_CHUNK_BYTES = 512 * 1024;
export const BROWSER_UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;

export type BrowserUploadFile = { filename: string; size: number };
export type BrowserUploadChunk = BrowserUploadFile & {
  type: "browser_upload_read";
  version: string;
  offset: number;
  base64: string;
};
export type BrowserUploadReadInput = { filePath: string; offset: number; version?: string; metadataOnly?: boolean };

export function validateUploadFile(value: unknown): BrowserUploadFile {
  const file = value as BrowserUploadFile | null;
  if (
    !file ||
    typeof file.filename !== "string" ||
    !file.filename ||
    /[\\/\0]/.test(file.filename) ||
    file.filename === "." ||
    file.filename === ".." ||
    Buffer.byteLength(file.filename) > 255
  ) {
    throw new Error("Upload filename must be a single filename of at most 255 bytes.");
  }
  if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error("Invalid upload file size.");
  return { filename: file.filename, size: file.size };
}

export function decodeUploadChunk(base64: unknown): Buffer {
  if (typeof base64 !== "string" || base64.length > Math.ceil(BROWSER_UPLOAD_CHUNK_BYTES / 3) * 4) {
    throw new Error("Upload chunk exceeds the 512 KiB limit.");
  }
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length > BROWSER_UPLOAD_CHUNK_BYTES) throw new Error("Upload chunk exceeds the 512 KiB limit.");
  if (bytes.toString("base64") !== base64) throw new Error("Invalid upload chunk encoding.");
  return bytes;
}

export function parseUploadTarget(input: Record<string, unknown>): { ref?: string; selector?: string; chooserId?: string } {
  const ref = input.ref ?? undefined;
  const selector = input.selector ?? undefined;
  const chooserId = input.chooserId ?? undefined;
  if ([ref, selector, chooserId].filter(value => value !== undefined).length !== 1) throw new Error("Provide exactly one of ref, selector or chooserId for the file input.");
  if (chooserId !== undefined) {
    if (typeof chooserId !== "string" || !/^[a-f0-9-]{36}$/.test(chooserId)) throw new Error("Invalid chooserId; use the current file chooser event id.");
    return { chooserId };
  }
  if (ref !== undefined) {
    if (typeof ref !== "string" || !/^(f\d+)?e\d+$/.test(ref))
      throw new Error("Invalid file input ref; use browser_read_page to get a fresh ref.");
    return { ref };
  }
  if (typeof selector !== "string" || !selector.trim()) throw new Error("File input selector must be a non-empty string.");
  return { selector };
}
