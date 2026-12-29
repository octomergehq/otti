/** The operands of a command: its value flags (`--flag value` or `--flag=value`), its flags without one, and the words left. */
import { CliValidationError } from "@ricsam/r5d-api/telemetry-node";

export type Operands = {
  positionals: string[];
  values: Map<string, string>;
  booleans: Set<string>;
  /** The values of the flags that may be repeated, in order; a flag that isn't given has none. */
  lists: Map<string, string[]>;
};

/** Reads `args` by the flags `command` takes, each once, those of `listFlags` any number of times. `-` alone is an operand
 * (stdin), and `--` ends the flags. `dashed`: so is a word that starts with one dash, as a rule may (`-done`). */
export function parseOperands(args: readonly string[], valueFlags: readonly string[], booleanFlags: readonly string[], command: string, listFlags: readonly string[] = [], { dashed = false } = {}): Operands {
  const parsed: Operands = { positionals: [], values: new Map(), booleans: new Set(), lists: new Map(listFlags.map((flag) => [flag, []])) };
  const withValue = [...valueFlags, ...listFlags];
  let flags = true;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (flags && arg === "--") {
      flags = false;
      continue;
    }
    if (flags && booleanFlags.includes(arg)) {
      if (parsed.booleans.has(arg)) throw new CliValidationError(`${arg} may only be given once`);
      parsed.booleans.add(arg);
      continue;
    }
    const inline = flags ? withValue.find((flag) => arg.startsWith(`${flag}=`)) : undefined;
    if (flags && (inline || withValue.includes(arg))) {
      const flag = inline ?? arg;
      if (parsed.values.has(flag)) throw new CliValidationError(`${flag} may only be given once`);
      const value = inline ? arg.slice(flag.length + 1) : args[++index];
      if (value === undefined || (!inline && value.startsWith("--") && value !== "-")) throw new CliValidationError(`Missing value for ${flag}`);
      const list = parsed.lists.get(flag);
      if (list) list.push(value);
      else parsed.values.set(flag, value);
      continue;
    }
    if (flags && arg.startsWith(dashed ? "--" : "-") && arg !== "-") throw new CliValidationError(`Unknown ${command} flag: ${arg}`);
    parsed.positionals.push(arg);
  }
  return parsed;
}
