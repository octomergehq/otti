/** The Bun a client runs on, against the oldest one it can. */
export type BunVersion = { major: number; minor: number; patch: number };

/** The version `process.versions.bun` names, such as `1.4.5` or
 * `1.4.6-canary.1+0123abc`; null when it names none. `text` is the version
 * as named, bounded. */
export function parseBunVersion(value: string | undefined): (BunVersion & { text: string }) | null {
  const match = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})/.exec(value ?? "");
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), text: value!.slice(0, 40) };
}

export function bunAtLeast(version: BunVersion, minimum: BunVersion): boolean {
  if (version.major !== minimum.major) return version.major > minimum.major;
  if (version.minor !== minimum.minor) return version.minor > minimum.minor;
  return version.patch >= minimum.patch;
}

const shown = ({ major, minor, patch }: BunVersion) => `${major}.${minor}${patch ? `.${patch}` : ""}`;

/** Why `command` doesn't start on the Bun it runs on, and what to do; null when
 * that Bun will do, or names no version. */
export function olderBun(command: string, minimum: BunVersion, version: string | undefined = process.versions.bun, executable: string = process.execPath): string | null {
  const running = parseBunVersion(version);
  if (!running || bunAtLeast(running, minimum)) return null;
  return `${command} needs Bun ${shown(minimum)} or newer, and it runs on Bun ${running.text} here (${executable}). Upgrade that Bun (\`bun upgrade\`, or the way it was installed) or put a newer Bun first on the PATH it starts with, then start ${command} again.`;
}
