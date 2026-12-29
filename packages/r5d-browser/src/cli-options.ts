import { CliValidationError } from "@ricsam/r5d-api/telemetry-node";

export type BrowserCliOptions = {
  baseUrl?: string;
  token?: string;
  apiKey?: string;
  /** Set only by `--config`: an explicitly named configuration replaces the
   * inherited OTTI_* variables and the default configuration. */
  configPath?: string;
  profilePath?: string;
  rootPath?: string;
  chromePath?: string;
  closeBrowserOnExit?: boolean;
  /** `--open-when-needed`: Chrome opens when an agent first needs it, not at the start. */
  openWhenNeeded?: boolean;
  autoUpdate?: boolean;
  /** `--keep-awake` or `--no-keep-awake`: this computer's setting from this start on, whether it is kept awake while
   * agents work on it. */
  keepAwake?: boolean;
  /** `--no-passkey-detection`: pages get no passkey script. */
  passkeyDetection?: boolean;
  help: boolean;
  version: boolean;
};

export type BrowserCommand = "start" | "help" | "version";

/** Argument mistakes are usage errors: printed as such, never as a failed start. */
export function parseBrowserArgs(argv: string[]): { command: BrowserCommand; options: BrowserCliOptions } {
  const options: BrowserCliOptions = { help: false, version: false };
  const positionals: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) continue;
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      options.version = true;
      continue;
    }
    if (arg === "--close-browser-on-exit") {
      options.closeBrowserOnExit = true;
      continue;
    }
    if (arg === "--open-when-needed") {
      options.openWhenNeeded = true;
      continue;
    }
    if (arg === "--no-passkey-detection") {
      options.passkeyDetection = false;
      continue;
    }
    if (arg === "--auto-update" || arg === "--no-auto-update") {
      if (options.autoUpdate !== undefined) throw new CliValidationError("Specify only one automatic update option");
      options.autoUpdate = arg === "--auto-update";
      continue;
    }
    if (arg === "--keep-awake" || arg === "--no-keep-awake") {
      if (options.keepAwake !== undefined) throw new CliValidationError("Specify only one of --keep-awake and --no-keep-awake");
      options.keepAwake = arg === "--keep-awake";
      continue;
    }

    const readOption = (name: string): string | undefined => {
      if (arg === name) {
        index += 1;
        const value = argv[index];
        if (!value || value.startsWith("--")) throw new CliValidationError(`Missing value for ${name}`);
        return value;
      }
      return arg.startsWith(`${name}=`) ? arg.slice(name.length + 1) : undefined;
    };
    const entries: Array<[string, "baseUrl" | "token" | "apiKey" | "configPath" | "profilePath" | "rootPath" | "chromePath"]> = [
      ["--base-url", "baseUrl"],
      ["--token", "token"],
      ["--api-key", "apiKey"],
      ["--config", "configPath"],
      ["--profile", "profilePath"],
      ["--root", "rootPath"],
      ["--chrome-path", "chromePath"],
    ];
    let matched = false;
    for (const [name, key] of entries) {
      const value = readOption(name);
      if (value !== undefined) {
        if (!value) throw new CliValidationError(`Missing value for ${name}`);
        options[key] = value;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    if (arg.startsWith("-")) throw new CliValidationError(`Unknown option: ${arg}`);
    positionals.push(arg);
  }

  if (options.version) return { command: "version", options };
  if (options.help || positionals.length === 0) return { command: "help", options };
  if (positionals[0] !== "start") throw new CliValidationError(`Unknown command: ${positionals[0]}`);
  if (positionals.length > 1) throw new CliValidationError(`Unexpected argument: ${positionals[1]}`);
  return { command: "start", options };
}
