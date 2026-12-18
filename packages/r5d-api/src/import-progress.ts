/**
 * Where a running repository import is: the step the server's import of a
 * project's remote runs, and how far it is where git or the upload measures it. The server records it while the import
 * runs (`project_import_progress`), the repository view carries it (`importProgress`), and the web app and `otti -p
 * <project> remote status` say it in the words below. The steps, in order:
 *
 * - `fetch`: git fetches the remote's default branch. Its `phase` is what git says it does: the remote prepares the
 *   history (`remote`: counts and compresses its objects), the objects arrive (`receive`, with the bytes received so
 *   far), git indexes what arrived (`index`: resolves deltas).
 * - `prepare`: the fetched history is checked as storage would check its checkout (`check`), then bundled for storage:
 *   git counts its objects (`count`), compresses those it can't reuse (`compress`) and writes the bundle (`write`).
 * - `upload`: the bundle goes to storage a chunk at a time (`bytes`: its size).
 * - `store`: storage publishes the history as the project's first branch (`bytes`: its size).
 * - `checkout`: storage makes the branch's directory in the account's workspace.
 *
 * `percent` is how much of the step, or of its phase, is done (0–100); a step without one shows only its words.
 */
export const IMPORT_STEPS = ["fetch", "prepare", "upload", "store", "checkout"] as const;
export type ImportStep = (typeof IMPORT_STEPS)[number];
export const IMPORT_PHASES = ["remote", "receive", "index", "check", "count", "compress", "write"] as const;
export type ImportPhase = (typeof IMPORT_PHASES)[number];

export type ImportProgress = {
  step: ImportStep;
  /** When the step began (ISO 8601). */
  since: string;
  /** What the step does now: the fetch's and the bundle's parts, as git names them. */
  phase?: ImportPhase;
  /** How much of the step (or of its phase) is done, 0–100. */
  percent?: number;
  /** `fetch`: the bytes received so far; `upload` and `store`: the history's size (its bundle). */
  bytes?: number;
};

/** "181 MiB", "4.2 MiB", "12 KiB": the size of a history. */
export function historySize(bytes: number): string {
  const mebibytes = bytes / (1024 * 1024);
  if (mebibytes >= 1024) return `${(mebibytes / 1024).toFixed(mebibytes >= 100 * 1024 ? 0 : 1)} GiB`;
  if (mebibytes >= 1) return `${mebibytes >= 100 ? mebibytes.toFixed(0) : mebibytes.toFixed(1)} MiB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KiB`;
}

const PREPARE_PHASE_WORDS: Partial<Record<ImportPhase, string>> = {
  check: "checking its files",
  count: "counting objects",
  compress: "compressing",
  write: "writing it",
};

/**
 * The import's step in words, for a sentence of its own or after "Importing repository: " (lowercase its first
 * letter there): "Fetching from GitHub (45%, 120 MiB)", "Uploading its history (60% of 781 MiB)", "Creating its
 * checkout". `remote` names where the history comes from: the provider ("GitHub") or the remote's host.
 */
export function importProgressWords(progress: ImportProgress, remote: string): string {
  const percent = typeof progress.percent === "number" ? `${Math.max(0, Math.min(100, Math.floor(progress.percent)))}%` : null;
  const size = typeof progress.bytes === "number" && progress.bytes > 0 ? historySize(progress.bytes) : null;
  const detail = (...parts: Array<string | null>) => {
    const text = parts.filter(Boolean).join(", ");
    return text ? ` (${text})` : "";
  };
  switch (progress.step) {
    case "fetch": {
      const from = `Fetching from ${remote}`;
      if (progress.phase === "remote") return `${from}${detail(`${remote} prepares it`, percent)}`;
      if (progress.phase === "index") return `${from}${detail(size ? `indexing ${size}` : "indexing it", percent)}`;
      return `${from}${detail(percent, size)}`;
    }
    case "prepare":
      return `Preparing its history${detail(progress.phase ? (PREPARE_PHASE_WORDS[progress.phase] ?? null) : null, percent)}`;
    case "upload":
      return `Uploading its history${detail(percent && size ? `${percent} of ${size}` : (percent ?? size))}`;
    case "store":
      return `Storing its history${detail(size)}`;
    case "checkout":
      return "Creating its checkout";
    default:
      return "Importing";
  }
}
