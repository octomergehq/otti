/** The browser's downloads folder. It can hold thousands of files, and
 * one listing of all of them (about 900 KB) once ended an agent's run, so
 * browser_list_downloads lists it a page at a time, newest first, optionally
 * only the files whose name contains some text. Agents delete a download they
 * no longer need with browser_delete_download, and the client deletes what it
 * keeps longer than needed (browser-downloads-cleanup.ts). Shared by the
 * server's preflight and the browser client. No browser or Node imports: the
 * server image ships this file. */

/** Announced by a browser client whose list_downloads pages and filters, and
 * that deletes a download (delete_download). */
export const BROWSER_DOWNLOADS_CAPABILITY = "browser-downloads.v1";
export const hasBrowserDownloads = (metadata: Record<string, unknown>) =>
  Array.isArray(metadata.capabilities) && metadata.capabilities.includes(BROWSER_DOWNLOADS_CAPABILITY);

export const DOWNLOAD_LIST_LIMITS = { defaultLimit: 20, maxLimit: 100, maxFilenameChars: 200, maxCursorChars: 2000 } as const;

/** Downloads stay 7 days after they were saved; the
 * client's own files for one copy into a chat's artifacts stay a day, long
 * enough for a page export's background transfer to resume. The client
 * sweeps at start and then hourly. */
export const DOWNLOAD_RETENTION = { downloadsMs: 7 * 24 * 60 * 60_000, generatedMs: 24 * 60 * 60_000, sweepIntervalMs: 60 * 60_000 } as const;

/** Names of the files the client writes only for the server to copy into a
 * chat's artifacts: screenshots, browser_run_js artifacts and page exports.
 * Hidden, like recordings (`.r5d-profile-*`), so they are never listed or
 * deleted by an agent. */
export const GENERATED_DOWNLOAD_PREFIX = ".r5d-generated-";

/** Longest download handle an agent can pass: the browser's handle of a
 * 255-byte name is 340 characters, the server's scoped one about 480. */
const MAX_DOWNLOAD_ID_CHARS = 2000;

/** One listed download. */
export type DownloadListEntry = { downloadId: string; filename: string; size: number; modifiedAt: string };
/** Where a page ended: the last file it listed. */
type DownloadListPosition = Pick<DownloadListEntry, "modifiedAt" | "filename">;
export type DownloadListRequest = { limit: number; filename?: string; after?: DownloadListPosition };

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Newest first, then by name: a total order, so a cursor never skips or repeats a file. */
export function compareDownloads(left: DownloadListPosition, right: DownloadListPosition): number {
  if (left.modifiedAt !== right.modifiedAt) return left.modifiedAt > right.modifiedAt ? -1 : 1;
  return left.filename < right.filename ? -1 : left.filename > right.filename ? 1 : 0;
}

/** Case- and normalization-insensitive: macOS may store a name decomposed. */
const comparable = (text: string) => text.normalize("NFC").toLowerCase();
export const matchesDownloadFilter = (filename: string, filter: string | undefined) =>
  filter === undefined || comparable(filename).includes(comparable(filter));

function encodeCursor(position: DownloadListPosition): string {
  const bytes = new TextEncoder().encode(JSON.stringify([position.modifiedAt, position.filename]));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): DownloadListPosition | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  try {
    const binary = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))));
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [modifiedAt, filename] = value;
    if (typeof modifiedAt !== "string" || !ISO_TIME.test(modifiedAt) || typeof filename !== "string" || !filename) return null;
    return { modifiedAt, filename };
  } catch {
    return null;
  }
}

/** Validates list_downloads' input (after null optionals were dropped) and
 * reads it. Throws a message the agent can act on. */
export function parseDownloadListInput(input: Readonly<Record<string, unknown>>): DownloadListRequest {
  const unknown = Object.keys(input).filter((key) => !["limit", "filename", "cursor"].includes(key));
  if (unknown.length) throw new Error(`list_downloads accepts only limit, filename and cursor, not ${unknown.join(", ")}.`);
  const { defaultLimit, maxLimit, maxFilenameChars, maxCursorChars } = DOWNLOAD_LIST_LIMITS;
  const limit = input.limit ?? defaultLimit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > maxLimit)
    throw new Error(`limit must be an integer from 1 to ${maxLimit}.`);
  const filename = input.filename;
  if (filename !== undefined && (typeof filename !== "string" || !filename.trim() || filename.length > maxFilenameChars))
    throw new Error(`filename is text that the listed files' names contain, 1 to ${maxFilenameChars} characters.`);
  let after: DownloadListPosition | undefined;
  if (input.cursor !== undefined) {
    after = typeof input.cursor === "string" && input.cursor.length <= maxCursorChars ? decodeCursor(input.cursor) ?? undefined : undefined;
    if (!after) throw new Error("cursor must be the exact nextCursor of an earlier browser_list_downloads result.");
  }
  return { limit, ...(filename !== undefined ? { filename } : {}), ...(after ? { after } : {}) };
}

/** Validates delete_download's input: one download handle. */
export function validateDownloadDeleteInput(input: Readonly<Record<string, unknown>>): void {
  const unknown = Object.keys(input).filter((key) => key !== "downloadId");
  if (unknown.length) throw new Error(`delete_download accepts only downloadId, not ${unknown.join(", ")}.`);
  if (typeof input.downloadId !== "string" || !input.downloadId || input.downloadId.length > MAX_DOWNLOAD_ID_CHARS)
    throw new Error("downloadId must be the exact downloadId of a file browser_list_downloads lists, or of a completed download in browser_events.");
}

/** One page of `entries`, which are sorted by compareDownloads and already
 * filtered. `total` counts every file that matches, `nextCursor` is set while
 * older ones remain. A cursor stays valid when files are added or deleted:
 * the next page starts after the position it names. */
export function pageDownloads<T extends DownloadListEntry>(entries: readonly T[], request: DownloadListRequest): { downloads: T[]; total: number; nextCursor?: string } {
  const after = request.after;
  let start = 0;
  if (after) {
    start = entries.findIndex((entry) => compareDownloads(entry, after) > 0);
    if (start < 0) start = entries.length;
  }
  const downloads = entries.slice(start, start + request.limit);
  const last = downloads.at(-1);
  return { downloads, total: entries.length, ...(last && start + downloads.length < entries.length ? { nextCursor: encodeCursor(last) } : {}) };
}
