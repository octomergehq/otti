/**
 * Git's ignore rules (gitignore(5)), the engine's own code: a port of the
 * pattern parsing and matching of Git's `dir.c` (`add_patterns_from_buffer`,
 * `trim_trailing_spaces`, `parse_path_pattern`, `match_basename`,
 * `match_pathname`, `last_matching_pattern_from_list`, `prep_exclude`) and of
 * `wildmatch.c` (WM_PATHNAME and WM_CASEFOLD), as of Git 2.43.
 *
 * Matching works on bytes, as Git's does: `?` matches one byte, so a pattern
 * meets a name's UTF-8 encoding, and a name that is not UTF-8 can be matched
 * too. Case folding (`core.ignorecase`) is ASCII-only, Git's own: it folds
 * exactly where `wildmatch.c` and `strncasecmp` fold, including the places
 * where Git does not (a bracket's single characters, an escaped letter).
 *
 * Precedence, as Git applies it: within one file the last matching pattern
 * wins; a deeper file wins over a shallower one; a repository's `info/exclude`
 * comes last. A path inside an excluded directory cannot be re-included: each
 * directory above the path is decided first, as a directory, by the files that
 * lie above it, and a directory that is excluded decides everything beneath it.
 * `decideIgnored` applies all of this to a chain of files; `scope.ts` applies
 * the same steps one directory at a time while it walks.
 */
import { evidenceName } from "./format";

/** The pattern that decided a path, for evidence: a remediation names the
 * rule that excludes a path. */
export type IgnoreRule = {
  /** The file it is in, as its `IgnoreFile` was named: a workspace path
   * (`projects/<slug>/<branch>/.gitignore`) or a repository's `info/exclude`. */
  source: string;
  /** Its line in that file, from 1. */
  line: number;
  /** The pattern as `git check-ignore -v` prints it: `!` for a negation, a
   * trailing `/` for a directory-only pattern, trailing spaces trimmed. A
   * pattern that is not UTF-8 is written with `\xNN` escapes. */
  pattern: string;
  /** A negation: the path it matches is re-included, not excluded. */
  negative: boolean;
};

/** One parsed pattern (Git's `struct path_pattern`). */
export type IgnorePattern = {
  /** The bytes Git matches: without the leading `!` and the trailing `/`. */
  readonly bytes: Uint8Array;
  readonly negative: boolean;
  /** A trailing `/`: matches directories only. */
  readonly mustBeDir: boolean;
  /** No `/` in the pattern: matches a path's last component, at any depth. */
  readonly noDir: boolean;
  /** `*literal`: matches names that end with the literal. */
  readonly endsWith: boolean;
  /** Length of the leading part without wildcards (`nowildcardlen`). */
  readonly prefix: number;
  readonly line: number;
  /** As `IgnoreRule.pattern`. */
  readonly text: string;
};

export type IgnoreOptions = {
  /** Match without regard to ASCII letter case, as Git does with `core.ignorecase`. */
  caseInsensitive?: boolean;
};

const SLASH = 0x2f;
const BACKSLASH = 0x5c;
const STAR = 0x2a;
const QUESTION = 0x3f;
const LBRACKET = 0x5b;
const RBRACKET = 0x5d;
const BANG = 0x21;
const CARET = 0x5e;
const DASH = 0x2d;
const COLON = 0x3a;
const SPACE = 0x20;
const HASH = 0x23;
const NEWLINE = 0x0a;
const RETURN = 0x0d;

// Git's sane_ctype (ctype.c): locale-independent, ASCII only; bytes from 128
// up have no class. One letter per byte 0..127: X control, Z control and
// space, S space, A letter, D digit, G glob special (* ? [ \), R regex
// special, P other punctuation, U the remaining punctuation (] and }).
const CT_SPACE = 1, CT_DIGIT = 2, CT_ALPHA = 4, CT_GLOB = 8, CT_REGEX = 16, CT_MAGIC = 32, CT_CNTRL = 64, CT_PUNCT = 128;
const CTYPE = new Uint8Array(256);
{
  const rows =
    "XXXXXXXXXZZXXZXX" + "XXXXXXXXXXXXXXXX" + "SPPPRPPPRRGRPPRP" + "DDDDDDDDDDPPPPPG" +
    "PAAAAAAAAAAAAAAA" + "AAAAAAAAAAAGGURP" + "PAAAAAAAAAAAAAAA" + "AAAAAAAAAAARRUPX";
  const bits: Record<string, number> = { X: CT_CNTRL, Z: CT_CNTRL | CT_SPACE, S: CT_SPACE, A: CT_ALPHA, D: CT_DIGIT, G: CT_GLOB, R: CT_REGEX, P: CT_MAGIC, U: CT_PUNCT };
  for (let index = 0; index < 128; index++) CTYPE[index] = bits[rows[index]!]!;
}
const isAlpha = (c: number) => (CTYPE[c]! & CT_ALPHA) !== 0;
const isUpper = (c: number) => isAlpha(c) && (c & 0x20) === 0;
const isLower = (c: number) => isAlpha(c) && (c & 0x20) !== 0;
const toLower = (c: number) => (isAlpha(c) ? c | 0x20 : c);
const toUpper = (c: number) => (isAlpha(c) ? c & ~0x20 : c);
const isGlobSpecial = (c: number) => (CTYPE[c]! & CT_GLOB) !== 0;
const isXDigit = (c: number) => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);

/** `wildmatch` flags. */
export const WM_CASEFOLD = 1;
export const WM_PATHNAME = 2;
const WM_MATCH = 0;
const WM_NOMATCH = 1;
const WM_ABORT_ALL = -1;
const WM_ABORT_TO_STARSTAR = -2;

function indexOfSlash(text: Uint8Array, from: number, end: number): number {
  for (let index = from; index < end; index++) if (text[index] === SLASH) return index;
  return -1;
}

/** `dowild` of wildmatch.c, on byte ranges: `pattern[p..pe)` against
 * `text[t..te)`. The end of a range plays the C string's NUL. */
function dowild(pattern: Uint8Array, p: number, pe: number, text: Uint8Array, t: number, te: number, flags: number): number {
  const start = p;
  const at = (index: number) => (index < pe ? pattern[index]! : 0);
  for (; p < pe; t++, p++) {
    let pc = pattern[p]!;
    let tc = t < te ? text[t]! : 0;
    if (tc === 0 && pc !== STAR) return WM_ABORT_ALL;
    if (flags & WM_CASEFOLD && isUpper(tc)) tc = toLower(tc);
    if (flags & WM_CASEFOLD && isUpper(pc)) pc = toLower(pc);
    switch (pc) {
      case BACKSLASH:
        // A literal match with the next character (not folded: Git's own).
        pc = at(++p);
        if (tc !== pc) return WM_NOMATCH;
        continue;
      default:
        if (tc !== pc) return WM_NOMATCH;
        continue;
      case QUESTION:
        if (flags & WM_PATHNAME && tc === SLASH) return WM_NOMATCH;
        continue;
      case STAR: {
        let matchSlash: boolean;
        if (at(++p) === STAR) {
          const previous = p;
          while (at(++p) === STAR) {}
          if (!(flags & WM_PATHNAME)) matchSlash = true;
          else if ((previous - start < 2 || pattern[previous - 2] === SLASH) && (p >= pe || pattern[p] === SLASH || (pattern[p] === BACKSLASH && at(p + 1) === SLASH))) {
            // `**/` matching no directory at all: try the rest right here.
            if (at(p) === SLASH && dowild(pattern, p + 1, pe, text, t, te, flags) === WM_MATCH) return WM_MATCH;
            matchSlash = true;
          } else matchSlash = false;
        } else matchSlash = !(flags & WM_PATHNAME);
        if (p >= pe) {
          // A trailing `**` matches everything; a trailing `*` only without a further slash.
          if (!matchSlash && indexOfSlash(text, t, te) >= 0) return WM_ABORT_TO_STARSTAR;
          return WM_MATCH;
        } else if (!matchSlash && pattern[p] === SLASH) {
          // One `*` followed by a slash matches the rest of this component.
          const slash = indexOfSlash(text, t, te);
          if (slash < 0) return WM_ABORT_ALL;
          t = slash;
          break;
        }
        for (;;) {
          if (tc === 0) break;
          if (!isGlobSpecial(pattern[p]!)) {
            // The text before the next literal belongs to the star.
            pc = pattern[p]!;
            if (flags & WM_CASEFOLD && isUpper(pc)) pc = toLower(pc);
            while ((tc = t < te ? text[t]! : 0) !== 0 && (matchSlash || tc !== SLASH)) {
              if (flags & WM_CASEFOLD && isUpper(tc)) tc = toLower(tc);
              if (tc === pc) break;
              t++;
            }
            if (tc !== pc) return matchSlash ? WM_ABORT_ALL : WM_ABORT_TO_STARSTAR;
          }
          const matched = dowild(pattern, p, pe, text, t, te, flags);
          if (matched !== WM_NOMATCH) {
            if (!matchSlash || matched !== WM_ABORT_TO_STARSTAR) return matched;
          } else if (!matchSlash && tc === SLASH) return WM_ABORT_TO_STARSTAR;
          tc = ++t < te ? text[t]! : 0;
        }
        return WM_ABORT_ALL;
      }
      case LBRACKET: {
        pc = at(++p);
        if (pc === CARET) pc = BANG;
        const negated = pc === BANG ? 1 : 0;
        if (negated) pc = at(++p);
        let previous = 0;
        let matched = 0;
        do {
          if (!pc) return WM_ABORT_ALL;
          if (pc === BACKSLASH) {
            pc = at(++p);
            if (!pc) return WM_ABORT_ALL;
            if (tc === pc) matched = 1;
          } else if (pc === DASH && previous && at(p + 1) && at(p + 1) !== RBRACKET) {
            pc = at(++p);
            if (pc === BACKSLASH) {
              pc = at(++p);
              if (!pc) return WM_ABORT_ALL;
            }
            if (tc <= pc && tc >= previous) matched = 1;
            else if (flags & WM_CASEFOLD && isLower(tc)) {
              const upper = toUpper(tc);
              if (upper <= pc && upper >= previous) matched = 1;
            }
            pc = 0; // the next `previous` is none: a range cannot start a range
          } else if (pc === LBRACKET && at(p + 1) === COLON) {
            p += 2;
            const name = p;
            for (; (pc = at(p)) && pc !== RBRACKET; p++) {}
            if (!pc) return WM_ABORT_ALL;
            const length = p - name - 1;
            if (length < 0 || pattern[p - 1] !== COLON) {
              // No `:]`: an ordinary `[` in the set.
              p = name - 2;
              pc = LBRACKET;
              if (tc === pc) matched = 1;
              continue;
            }
            const inClass = characterClass(pattern, name, length, tc, flags);
            if (inClass === null) return WM_ABORT_ALL; // malformed [:class:]
            if (inClass) matched = 1;
            pc = 0;
          } else if (tc === pc) matched = 1;
        } while (((previous = pc), (pc = at(++p))) !== RBRACKET);
        if (matched === negated || (flags & WM_PATHNAME && tc === SLASH)) return WM_NOMATCH;
        continue;
      }
    }
  }
  return t < te ? WM_NOMATCH : WM_MATCH;
}

const CLASSES = ["alnum", "alpha", "blank", "cntrl", "digit", "graph", "lower", "print", "punct", "space", "upper", "xdigit"] as const;
/** Whether `c` is in the `[:name:]` class `pattern[name..name+length)`, or
 * null for a class Git does not know. */
function characterClass(pattern: Uint8Array, name: number, length: number, c: number, flags: number): boolean | null {
  const found = CLASSES.find((known) => known.length === length && known.split("").every((letter, index) => letter.charCodeAt(0) === pattern[name + index]));
  const ct = CTYPE[c]!;
  switch (found) {
    case "alnum": return (ct & (CT_ALPHA | CT_DIGIT)) !== 0;
    case "alpha": return (ct & CT_ALPHA) !== 0;
    case "blank": return c === SPACE || c === 0x09;
    case "cntrl": return (ct & CT_CNTRL) !== 0;
    case "digit": return (ct & CT_DIGIT) !== 0;
    case "graph": return c > 0x20 && c <= 0x7e;
    case "lower": return isLower(c);
    case "print": return c >= 0x20 && c <= 0x7e;
    case "punct": return (ct & (CT_PUNCT | CT_REGEX | CT_GLOB | CT_MAGIC)) !== 0;
    case "space": return (ct & CT_SPACE) !== 0;
    case "upper": return isUpper(c) || (!!(flags & WM_CASEFOLD) && isLower(c));
    case "xdigit": return isXDigit(c);
    default: return null;
  }
}

const encoder = new TextEncoder();
const bytesOf = (value: string | Uint8Array) => (typeof value === "string" ? encoder.encode(value) : value);

/** Git's `wildmatch(pattern, text, flags)`: whether the glob matches. */
export function wildmatch(pattern: string | Uint8Array, text: string | Uint8Array, flags = 0): boolean {
  const p = bytesOf(pattern), t = bytesOf(text);
  return dowild(p, 0, p.length, t, 0, t.length, flags) === WM_MATCH;
}

/** `fspathncmp` for `length` bytes: equal, folding ASCII case when asked. */
function sameBytes(a: Uint8Array, aStart: number, b: Uint8Array, bStart: number, length: number, fold: boolean): boolean {
  for (let index = 0; index < length; index++) {
    const x = a[aStart + index]!, y = b[bStart + index]!;
    if (x !== y && (!fold || toLower(x) !== toLower(y))) return false;
  }
  return true;
}

/** `simple_length`: bytes before the first glob special character. */
function simpleLength(bytes: Uint8Array, from: number, end: number): number {
  let index = from;
  while (index < end && !isGlobSpecial(bytes[index]!)) index++;
  return index - from;
}

/** Git's `trim_trailing_spaces`: the end of `line[start..end)` without its
 * trailing spaces, unless the last is escaped with a backslash. Only spaces,
 * not tabs. */
function trimTrailingSpaces(line: Uint8Array, start: number, end: number): number {
  let lastSpace = -1;
  for (let index = start; index < end; index++) {
    const c = line[index]!;
    if (c === SPACE) {
      if (lastSpace < 0) lastSpace = index;
    } else if (c === BACKSLASH) {
      if (++index >= end) return end;
      lastSpace = -1;
    } else lastSpace = -1;
  }
  return lastSpace < 0 ? end : lastSpace;
}

/** Git's `parse_path_pattern` on one trimmed line. */
function parsePattern(line: Uint8Array, start: number, end: number, number: number): IgnorePattern | null {
  let from = start;
  const negative = from < end && line[from] === BANG;
  if (negative) from++;
  let length = end - from;
  const mustBeDir = length > 0 && line[from + length - 1] === SLASH;
  if (mustBeDir) length--;
  // An empty pattern (`!`, `/`, a line of spaces) matches nothing: a path's
  // last component is never empty.
  if (!length) return null;
  let noDir = true;
  for (let index = from; index < from + length; index++) if (line[index] === SLASH) { noDir = false; break; }
  // Git measures both on the pattern with its trailing slash.
  const prefix = Math.min(simpleLength(line, from, end), length);
  const endsWith = line[from] === STAR && simpleLength(line, from + 1, end) === end - from - 1;
  const bytes = new Uint8Array(line.subarray(from, from + length));
  const shown = evidenceName(Buffer.from(line.buffer, line.byteOffset + start, end - start));
  return { bytes, negative, mustBeDir, noDir, endsWith, prefix, line: number, text: shown };
}

/**
 * One ignore file: a `.gitignore` (whose patterns are relative to its
 * directory) or a repository's `info/exclude` (relative to the checkout's
 * root, which is then its `directory`).
 */
export class IgnoreFile {
  /** UTF-8 length of `directory`: a pathname pattern meets the path after `directory/`. */
  private readonly base: number;
  private constructor(
    /** The workspace-relative directory the patterns are relative to; `""` is the workspace root. */
    readonly directory: string,
    /** How evidence names this file. */
    readonly source: string,
    readonly patterns: readonly IgnorePattern[],
  ) {
    this.base = directory ? encoder.encode(directory).length + 1 : 0;
  }

  /** Parses a file's content as Git's `add_patterns` reads a file: a UTF-8
   * byte order mark at the start is skipped; lines end at `\n` or at the end
   * of the file, a `\r` before that is dropped; blank lines and lines
   * starting with `#` are skipped; trailing spaces are trimmed unless
   * escaped; a NUL ends the line, as it ends Git's C string. */
  static parse(content: string | Uint8Array, options: { directory: string; source: string }): IgnoreFile {
    const bytes = bytesOf(content);
    const patterns: IgnorePattern[] = [];
    let start = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    let line = 1;
    // Git appends a newline to what it read, so the last line ends like any other.
    for (let index = start; index <= bytes.length; index++) {
      if (index < bytes.length && bytes[index] !== NEWLINE) continue;
      if (index > start && bytes[start] !== HASH) {
        let end = index;
        if (bytes[end - 1] === RETURN) end--;
        const nul = bytes.subarray(start, end).indexOf(0);
        if (nul >= 0) end = start + nul;
        const pattern = parsePattern(bytes, start, trimTrailingSpaces(bytes, start, end), line);
        if (pattern) patterns.push(pattern);
      }
      line++;
      start = index + 1;
    }
    return new IgnoreFile(options.directory, options.source, patterns);
  }

  get empty() {
    return this.patterns.length === 0;
  }

  /** `IgnoreRule` for one of this file's patterns. */
  rule(pattern: IgnorePattern): IgnoreRule {
    return { source: this.source, line: pattern.line, pattern: pattern.text, negative: pattern.negative };
  }

  /**
   * The last pattern of this file that matches (Git's
   * `last_matching_pattern_from_list`), or null. `path` is the
   * workspace-relative path's bytes, beneath this file's directory;
   * `basename` is where its last component starts.
   */
  lastMatch(path: Uint8Array, basename: number, isDirectory: boolean, caseInsensitive = false): IgnorePattern | null {
    for (let index = this.patterns.length - 1; index >= 0; index--) {
      const pattern = this.patterns[index]!;
      if (pattern.mustBeDir && !isDirectory) continue;
      if (pattern.noDir ? matchBasename(path, basename, pattern, caseInsensitive) : matchPathname(path, this.base, pattern, caseInsensitive)) return pattern;
    }
    return null;
  }
}

/** Git's `match_basename`, flags without WM_PATHNAME. */
function matchBasename(path: Uint8Array, basename: number, pattern: IgnorePattern, fold: boolean): boolean {
  const bytes = pattern.bytes, length = bytes.length, nameLength = path.length - basename;
  if (pattern.prefix === length) return length === nameLength && sameBytes(bytes, 0, path, basename, length, fold);
  if (pattern.endsWith) return length - 1 <= nameLength && sameBytes(bytes, 1, path, path.length - (length - 1), length - 1, fold);
  return dowild(bytes, 0, length, path, basename, path.length, fold ? WM_CASEFOLD : 0) === WM_MATCH;
}

/** Git's `match_pathname`: the pattern has its file's directory in front of
 * it (`path[0..base)` is that directory and its slash). */
function matchPathname(path: Uint8Array, base: number, pattern: IgnorePattern, fold: boolean): boolean {
  const bytes = pattern.bytes;
  let p = 0, prefix = pattern.prefix;
  if (bytes[0] === SLASH) {
    p++;
    prefix--;
  }
  let name = base;
  if (path.length < name) return false;
  if (prefix > 0) {
    // The literal part must match exactly; without a wildcard it is all.
    if (prefix > path.length - name || !sameBytes(bytes, p, path, name, prefix, fold)) return false;
    p += prefix;
    name += prefix;
    if (p === bytes.length && name === path.length) return true;
  }
  return dowild(bytes, p, bytes.length, path, name, path.length, WM_PATHNAME | (fold ? WM_CASEFOLD : 0)) === WM_MATCH;
}

/** Whether `path` lies strictly beneath `directory` (`""` holds everything). */
const beneath = (path: string, directory: string) => !directory || (path.length > directory.length && path.startsWith(directory) && path.charCodeAt(directory.length) === SLASH);

/** The last matching pattern among `files` (outermost, lowest precedence,
 * first) that apply to `path`, innermost file first. */
function lastMatchOf(files: readonly IgnoreFile[], path: string, bytes: Uint8Array, isDirectory: boolean, fold: boolean): { file: IgnoreFile; pattern: IgnorePattern } | null {
  const basename = bytes.lastIndexOf(SLASH) + 1;
  for (let index = files.length - 1; index >= 0; index--) {
    const file = files[index]!;
    if (!beneath(path, file.directory)) continue;
    const pattern = file.lastMatch(bytes, basename, isDirectory, fold);
    if (pattern) return { file, pattern };
  }
  return null;
}

/**
 * Whether Git's ignore rules exclude `path` (workspace-relative, `/`-separated),
 * as `git check-ignore --no-index -v` decides it. `files` are the ignore files
 * in order of precedence, lowest first: a repository's `info/exclude`, then the
 * `.gitignore` files from the outermost directory down. A file applies to the
 * paths strictly beneath its directory. Each directory above `path` is decided
 * first, as a directory, by the files above it; the first that is excluded
 * decides `path`, with `directory` naming it.
 *
 * `rule` is the deciding pattern, also when it is a negation (`ignored` is
 * false then), as `git check-ignore -v` reports it.
 */
export function decideIgnored(
  files: readonly IgnoreFile[],
  path: string,
  isDirectory: boolean,
  options: IgnoreOptions = {},
): { ignored: boolean; rule?: IgnoreRule; directory?: string } {
  const fold = !!options.caseInsensitive;
  for (let slash = path.indexOf("/"); slash > 0; slash = path.indexOf("/", slash + 1)) {
    const directory = path.slice(0, slash);
    const match = lastMatchOf(files, directory, encoder.encode(directory), true, fold);
    if (match && !match.pattern.negative) return { ignored: true, rule: match.file.rule(match.pattern), directory };
  }
  const match = lastMatchOf(files, path, encoder.encode(path), isDirectory, fold);
  if (!match) return { ignored: false };
  return { ignored: !match.pattern.negative, rule: match.file.rule(match.pattern) };
}
