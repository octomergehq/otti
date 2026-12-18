import { z } from "zod";

/**
 * Branch names: the one rule the server, storage, the workers, the agent
 * tools, r5dctl and the web share.
 *
 * The base is GitHub's rule, the industry's standard: every name Git takes as
 * a branch (`git check-ref-format --branch`, `gitBranchNameProblem`) except
 * those GitHub refuses (40 or 64 hexadecimal digits, a `refs/` prefix, a ref
 * over 255 bytes). r5d is stricter where the machines it puts a name on need
 * it, each a constant below: every worker, Macs among them, checks a branch
 * out at `projects/<slug>/<branch>` and keeps it as a ref, so a name is in
 * Unicode NFC, holds only characters Unicode assigns and is not `@`; and it
 * has no bidirectional override or isolate control, which would reorder how
 * the rest of it reads. Within a project,
 * names a file system that ignores case or Unicode form would take for one
 * another collide (`branchNameConflict`). Every refusal says what is wrong
 * and states the rule.
 */

/** The longest name, in bytes of UTF-8: GitHub refuses a ref longer than 255
 * bytes, `refs/heads/` included (GH005, "refs longer than 255 bytes are not
 * allowed"). A loose ref and its `.lock` file then fit a 255-byte file name
 * on every worker. */
export const BRANCH_NAME_MAX_BYTES = 244;
/** Names GitHub refuses because they look like object IDs (GH002, "branch or
 * tag names consisting of 40 or 64 hex characters are not allowed"), in
 * either case. */
export const GITHUB_OBJECT_ID_NAME = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
/** The prefix GitHub refuses (GH014, "branch or tag names starting with
 * 'refs/' are not allowed"), as it looks like a full ref name. Case matters:
 * GitHub takes `Refs/x`. */
export const GITHUB_REFUSED_PREFIX = "refs/";
/** Whether a name must be in Unicode Normalization Form C (GitHub takes
 * others): macOS compares names without regard to their normalization, and
 * Git there precomposes the names it is given (`core.precomposeUnicode`), so
 * a decomposed name would not survive a Mac. */
export const BRANCH_NAME_REQUIRES_NFC = true;
/** Names GitHub takes that r5d refuses: `@`, which Git reads as HEAD
 * (`git worktree add <path> @` fails, and every worker runs it). */
export const BRANCH_NAMES_REFUSED: readonly string[] = ["@"];
/** Code points r5d refuses in a name (GitHub takes them): the bidirectional
 * embeddings, overrides and isolates, which reorder how the rest of a name
 * reads. Every other character GitHub takes, invisible ones included, is
 * taken as it is. */
export const BRANCH_NAME_REFUSED_CODE_POINTS = /[\u202A-\u202E\u2066-\u2069]/u;
/** The C1 control characters, U+0080–U+009F, which Git takes (it refuses
 * only ASCII ones): a terminal can read U+009B as the start of a control
 * sequence and U+0085 is a line break, so a name with one could change what
 * a terminal or an agent shows. Refused like the ASCII ones, so that "no
 * control characters" holds. */
export const BRANCH_NAME_C1_CONTROLS = /[\u0080-\u009F]/u;
/** Code points Unicode doesn't assign (general category Cn: unassigned code
 * points and noncharacters), by this runtime's Unicode tables. APFS refuses
 * them in file names ("Illegal byte sequence", observed for U+0378 on macOS
 * 15.6.1, with `mkdir`, `git branch` and `git worktree add`), so no Mac
 * worker could hold such a checkout or ref. Checked where a name is given to
 * r5d (`branchNameProblem`), not where r5d reads a name it already holds
 * (`heldBranchNameProblem`): storage's and a worker's runtime may know an
 * older Unicode version than the one that took the name. */
export const BRANCH_NAME_UNASSIGNED = /\p{Cn}/u;
/** The earlier, stricter rule, from before branch names followed GitHub's:
 * at most 150 characters of ASCII letters, digits, `-` and `_`, in
 * `/`-separated segments that each start with a letter or digit. A branch
 * named under it keeps working (`heldBranchNameProblem`), though the current
 * rule refuses three kinds of its names for new branches: 40 or 64
 * hexadecimal digits and a `refs/` prefix (GitHub's) and `HEAD` (Git's). */
const EARLIER_RULE = /^(?=.{1,150}$)[A-Za-z0-9][A-Za-z0-9_-]*(?:\/[A-Za-z0-9][A-Za-z0-9_-]*)*$/;

/** The rule as agents and people read it: in tool and CLI descriptions, and after every refusal. It names no product:
 * the server, the app, r5dctl and agents all show it, and each installation names its product. */
export const BRANCH_NAME_RULE =
  `Branch names follow GitHub's rule: what git check-ref-format --branch takes (no spaces, control characters or ~ ^ : ? * [ \\, no "..", "@{" or "//", no part starting with "." or ending with ".lock", not starting with "-" or "/", not ending with "." or "/", not "HEAD"), at most ${BRANCH_NAME_MAX_BYTES} bytes, not 40 or 64 hexadecimal digits, not starting with "${GITHUB_REFUSED_PREFIX}"; and beyond GitHub's rule: ${BRANCH_NAME_REQUIRES_NFC ? "Unicode NFC, " : ""}only characters Unicode assigns, not ${BRANCH_NAMES_REFUSED.map((name) => JSON.stringify(name)).join(" or ")}, no C1 control characters or bidirectional override or isolate controls, and not differing from another branch of the project only in case or Unicode form (release/2.4.0, feat#12 and Café are fine).`;

/** Characters Git never takes in a refname (refs.c `refname_disposition` 4
 * and 5): ASCII control characters, space, `~ ^ : ? * [ \`. */
const GIT_FORBIDDEN = /[\x00-\x20\x7f~^:?*[\\]/;
/** A lone UTF-16 surrogate: the name has no UTF-8 encoding. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** One character a refusal names: quoted when it is visible, else a space or its code point. */
function characterName(character: string): string {
  if (character === " ") return "a space";
  if (/^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u.test(character)) return JSON.stringify(character);
  return `U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
}
const characterList = (characters: string[]) =>
  `${characters.slice(0, 5).map(characterName).join(", ")}${characters.length > 5 ? " and other characters" : ""}`;
const joined = (problems: string[]) => (problems.length < 2 ? problems[0]! : `${problems.slice(0, -1).join(", ")} and ${problems.at(-1)}`);

/** `value`'s length in bytes of UTF-8 (a lone surrogate counts as the three bytes of U+FFFD). */
export function utf8Length(value: string): number {
  let bytes = 0;
  for (const character of value) {
    const point = character.codePointAt(0)!;
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/**
 * Why Git refuses `name` as the part of a refname after its namespace
 * (`refs/heads/<name>`), as predicates, or []: refs.c's `check_refname_format`.
 * Git judges bytes; every byte of a name's non-ASCII characters is one Git
 * allows, so only its ASCII characters matter here.
 */
function refnameProblems(name: string): string[] {
  if (!name) return ["is empty"];
  const problems: string[] = [];
  const forbidden = [...new Set([...name].filter((character) => GIT_FORBIDDEN.test(character)))];
  if (forbidden.length) problems.push(`contains ${characterList(forbidden)}`);
  if (name.includes("..")) problems.push('contains ".."');
  if (name.includes("@{")) problems.push('contains "@{"');
  if (name.startsWith("/")) problems.push('starts with "/"');
  if (name.endsWith("/")) problems.push('ends with "/"');
  if (name.includes("//")) problems.push('contains "//"');
  if (name.endsWith(".")) problems.push('ends with "."');
  const parts = name.split("/");
  const dotted = parts.find((part) => part.startsWith("."));
  if (dotted) problems.push(parts.length === 1 ? 'starts with "."' : `has the part ${shownBranchName(dotted)}, which starts with "."`);
  const locked = parts.find((part) => part.endsWith(".lock"));
  if (locked) problems.push(parts.length === 1 ? 'ends with ".lock"' : `has the part ${shownBranchName(locked)}, which ends with ".lock"`);
  return problems;
}
/** Why Git refuses `name` as a branch, as predicates (`contains ".."`), or []
 * when it takes it: the refname rule of `refs/heads/<name>` and branch.c's
 * `strbuf_check_branch_ref`, which `git check-ref-format --branch` applies. */
function gitBranchProblems(name: string): string[] {
  const problems = refnameProblems(name);
  if (name.startsWith("-")) problems.push('starts with "-"');
  if (name === "HEAD") problems.push("is reserved by Git for the current commit");
  return problems;
}

/** What Git refuses in `name` as a branch (`git check-ref-format --branch`),
 * as a predicate, or null when Git takes it. r5d's own limits are
 * `branchNameProblem`'s. */
export function gitBranchNameProblem(name: string): string | null {
  const problems = gitBranchProblems(name);
  return problems.length ? joined(problems) : null;
}
/** Whether Git takes `ref` as a refname under `namespace` (`refs/heads/`):
 * `git check-ref-format` of the whole ref, for the refs a store holds, which
 * r5d wrote under this rule or an earlier one. */
export function isGitRefUnder(ref: string, namespace: string): boolean {
  return ref.startsWith(namespace) && namespace.endsWith("/") && refnameProblems(ref.slice(namespace.length)).length === 0 && !LONE_SURROGATE.test(ref);
}

/** Why r5d refuses `name`, as predicates; `assigned` also checks that every
 * code point is one Unicode assigns (`BRANCH_NAME_UNASSIGNED`). */
function ruleProblems(name: string, assigned: boolean): string[] {
  const problems = gitBranchProblems(name);
  if (LONE_SURROGATE.test(name)) problems.push("is not valid Unicode");
  else {
    const bytes = utf8Length(name);
    if (bytes > BRANCH_NAME_MAX_BYTES) problems.push(`is ${bytes} bytes long in UTF-8, over the ${BRANCH_NAME_MAX_BYTES} allowed`);
    if (BRANCH_NAME_REQUIRES_NFC && name !== name.normalize("NFC")) problems.push("is not in Unicode NFC (it writes a character as two, such as a letter and a separate accent)");
    const unassigned = assigned ? unassignedProblem(name) : null;
    if (unassigned) problems.push(unassigned);
  }
  if (GITHUB_OBJECT_ID_NAME.test(name)) problems.push(`is ${name.length} hexadecimal digits, which GitHub refuses as it looks like an object ID`);
  if (name.startsWith(GITHUB_REFUSED_PREFIX)) problems.push(`starts with "${GITHUB_REFUSED_PREFIX}", which GitHub refuses`);
  if (BRANCH_NAMES_REFUSED.includes(name)) problems.push(name === "@" ? "is reserved by Git as shorthand for HEAD" : "is a name Git reads as something else");
  const refused = [...new Set([...name].filter((character) => BRANCH_NAME_REFUSED_CODE_POINTS.test(character)))];
  if (refused.length) problems.push(`contains the bidirectional control${refused.length === 1 ? "" : "s"} ${characterList(refused)}`);
  const c1 = [...new Set([...name].filter((character) => BRANCH_NAME_C1_CONTROLS.test(character)))];
  if (c1.length) problems.push(`contains the control character${c1.length === 1 ? "" : "s"} ${characterList(c1)}`);
  return problems;
}

/** The code points of `name` this runtime's Unicode tables say Unicode doesn't assign, as a predicate, or null. */
function unassignedProblem(name: string): string | null {
  const unassigned = [...new Set([...name].filter((character) => BRANCH_NAME_UNASSIGNED.test(character)))];
  return unassigned.length ? `contains ${characterList(unassigned)}, which Unicode doesn't assign; macOS refuses ${unassigned.length === 1 ? "it" : "them"} in file names` : null;
}

/** What r5d refuses in a name given to it, as a predicate (`contains ".."`,
 * `is 245 bytes long in UTF-8, over the 244 allowed`), or null when it takes
 * it: Git's rule, GitHub's and r5d's. `unassigned: false` leaves out whether
 * Unicode assigns every code point, which depends on the runtime's tables: the
 * web checks it apart (`unassignedCodePointsProblem`), as a browser's tables
 * may be older than the server's, which decide. */
export function branchNameProblem(name: string, options: { unassigned?: boolean } = {}): string | null {
  if (!name) return "is empty";
  const problems = ruleProblems(name, options.unassigned ?? true);
  return problems.length ? joined(problems) : null;
}
/** Whether `name` holds code points Unicode doesn't assign by this runtime's
 * tables (`BRANCH_NAME_UNASSIGNED`), as `branchNameProblem` words it, or null.
 * The web shows it under a name without refusing it, and the server decides. */
export function unassignedCodePointsProblem(name: string): string | null {
  return LONE_SURROGATE.test(name) ? null : unassignedProblem(name);
}
/** `branchNameProblem` for a name of a branch that exists (storage's and the
 * workers' wire, a request naming a branch it doesn't create): all of it but
 * whether Unicode assigns every code point, which depends on the runtime's
 * Unicode version; and a name the earlier rule took (`EARLIER_RULE`), as
 * `0123…` of 40 hexadecimal digits, is held too, so that its branch can still
 * be opened, archived and deleted. */
export function heldBranchNameProblem(name: string): string | null {
  if (!name) return "is empty";
  if (EARLIER_RULE.test(name)) return null;
  const problems = ruleProblems(name, false);
  return problems.length ? joined(problems) : null;
}

export function isBranchName(name: string, options: { unassigned?: boolean } = {}): boolean {
  return branchNameProblem(name, options) === null;
}

/** Whether storage of every release keeps a branch of this name: the earlier
 * rule (`EARLIER_RULE`) takes it. Storage without the capability
 * `storage-git-branch-names-v1` refuses any other name in its requests and
 * can't read a ref of one back, so r5d creates such a name only where storage
 * advertises the capability. */
export function earlierRuleTakes(name: string): boolean {
  return EARLIER_RULE.test(name);
}
/** The refusal of a new branch's name this installation's storage can't keep
 * yet: one the earlier rule refuses, while storage doesn't advertise
 * `storage-git-branch-names-v1`. It says what to do meanwhile. `product`
 * names the product as its reader knows it (the server's
 * `editionProductName()`, the app's `PRODUCT_NAME`, "r5d" in texts agents
 * read); `subject` names where the name comes from when it isn't one the user
 * typed. */
export function storageUpgradeRefusal(name: string, product: string, subject?: string): string {
  const shown = shownBranchName([...name].length > 80 ? `${[...name].slice(0, 79).join("")}…` : name);
  return `${subject ? `${subject}: t` : "T"}his ${product} installation's storage doesn't take branch names like ${shown} yet. Until it is upgraded, a new branch's name is at most 150 characters of ASCII letters, digits, "-" and "_", in "/"-separated segments that each start with a letter or digit (release/2-4-0, not release/2.4.0).`;
}

/** `name` quoted for a message: JSON's quoting, with the characters that
 * don't show (control, format and separator characters, and code points
 * Unicode doesn't assign) as escapes (`\u0085`, `\u{E0080}`), so that a
 * refusal never reorders, hides or acts on part of what it says. */
export function shownBranchName(name: string): string {
  return JSON.stringify(name).replace(/[\p{Cc}\p{Cf}\p{Cn}\p{Zl}\p{Zp}]/gu, (character) => {
    const point = character.codePointAt(0)!, hex = point.toString(16).toUpperCase();
    return point > 0xffff ? `\\u{${hex}}` : `\\u${hex.padStart(4, "0")}`;
  });
}
/** A name in a line people read before the server has judged it (r5dctl's
 * progress lines echo what was typed): as it is, unless it holds a control
 * character, a line or paragraph separator or a bidirectional control, which
 * could act on a terminal or reorder the line; then `shownBranchName`'s
 * escaped form. */
export function printedBranchName(name: string): string {
  return /[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]/u.test(name) ? shownBranchName(name) : name;
}

/** The refusal of `problem` in `name`: the name, what is wrong with it and the rule. */
function refusalOf(name: string, problem: string | null, subject?: string): string | null {
  if (!problem) return null;
  const shown = shownBranchName([...name].length > 80 ? `${[...name].slice(0, 79).join("")}…` : name);
  return `${subject ? `${subject} ` : ""}${shown} ${problem}. ${BRANCH_NAME_RULE}`;
}
/**
 * The refusal of a branch name r5d does not accept, or null when it accepts
 * it: the name, what is wrong with it and the rule, such as
 * `Branch name "foo.lock" ends with ".lock". Branch names follow …`. `subject`
 * names the field; omit it where a schema path names the field instead.
 */
export function branchNameRefusal(name: string, subject?: string): string | null {
  return refusalOf(name, branchNameProblem(name), subject);
}
/** The refusal of a name of a branch that exists (`heldBranchNameProblem`), or null. */
export function heldBranchNameRefusal(name: string, subject?: string): string | null {
  return refusalOf(name, heldBranchNameProblem(name), subject);
}

/** A branch name r5d accepts; a refused one's issue message is its branchNameRefusal. */
export const branchNameSchema = z.string().superRefine((name, context) => {
  const refusal = branchNameRefusal(name);
  if (refusal) context.addIssue({ code: "custom", message: refusal });
});
/** A branch name r5d holds (`heldBranchNameProblem`): storage's and the workers' wire, a branch a request names. */
export const heldBranchNameSchema = z.string().superRefine((name, context) => {
  const refusal = heldBranchNameRefusal(name);
  if (refusal) context.addIssue({ code: "custom", message: refusal });
});

/** Code points HFS+ ignores in a name (Git's `is_hfs_dotgit` list): there
 * `a\u200Db` is `ab`. The same list as workspace-objects.ts's `foldEntryName`. */
const HFS_IGNORABLE = /[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/g;
/** One name as a file system that ignores case and Unicode form may compare
 * it: without the code points HFS+ ignores, compatibility-normalized, each
 * code point lower-, upper- and lower-cased (so that `ß`, `ẞ` and `ss` meet),
 * normalized again. Broader than any one file system, never narrower. */
function foldName(name: string): string {
  let folded = "";
  for (const character of name.replace(HFS_IGNORABLE, "").normalize("NFKC")) folded += character.toLowerCase().toUpperCase().toLowerCase();
  return folded.normalize("NFKC").replace(HFS_IGNORABLE, "");
}
/** `path`'s `/`-separated parts as a file system that ignores case and Unicode form may compare them. */
export function foldedPathParts(path: string): string[] {
  return path.split("/").map(foldName);
}
/**
 * How two `/`-separated paths (checkout directories, branch names) relate
 * where a file system ignores case and Unicode form: `same` when they would be
 * one directory, `inside` when `path` would lie inside `other`, `around` when
 * `other` would lie inside `path`, else null. Equal paths are `same`.
 */
export function foldedPathRelation(path: string, other: string): "same" | "inside" | "around" | null {
  const ours = foldedPathParts(path), theirs = foldedPathParts(other);
  const shorter = Math.min(ours.length, theirs.length);
  for (let index = 0; index < shorter; index++) if (ours[index] !== theirs[index]) return null;
  return ours.length === theirs.length ? "same" : ours.length > theirs.length ? "inside" : "around";
}

/** A branch of a project that keeps a new branch from being named so, and how. */
export type BranchNameConflict = { branch: string; relation: "same" | "inside" | "around"; exact: boolean };
/**
 * The branch of `existing` (the project's other branches) whose checkout a
 * branch named `name` would share or nest with, or null: one whose name is
 * the same but for case or Unicode form (`same`), one whose checkout would
 * hold this one's (`inside`, `Fix` for `fix/login`), or one this one's would
 * hold (`around`). `exact` when the names relate without folding (`fix` and
 * `fix/login`, which Git refuses too). The name itself is not a conflict.
 */
export function branchNameConflict(name: string, existing: Iterable<string>): BranchNameConflict | null {
  for (const branch of existing) {
    if (branch === name) continue;
    const relation = foldedPathRelation(name, branch);
    if (relation) return { branch, relation, exact: relation !== "same" && (name.startsWith(`${branch}/`) || branch.startsWith(`${name}/`)) };
  }
  return null;
}
/** Why a branch can't be named `name` beside `conflict.branch`, as a
 * sentence without its final stop: the names, how they meet, and why.
 * `other` names the other branch ("the archived branch"). */
export function branchNameConflictReason(name: string, conflict: BranchNameConflict, other = "branch"): string {
  const ours = shownBranchName(name), theirs = `${other} ${shownBranchName(conflict.branch)}`;
  const why = conflict.exact ? "" : " where a file system ignores case (a Mac's, by default), and every worker keeps a checkout of each branch";
  if (conflict.relation === "same")
    return `Branch ${ours} differs from ${theirs} only in case or Unicode form: every worker keeps a checkout of each branch, and a file system that ignores case (a Mac's, by default) would make them one directory`;
  return conflict.relation === "inside"
    ? `Branch ${ours}'s checkout would lie inside the checkout of ${theirs}${why}`
    : `The checkout of ${theirs} would lie inside branch ${ours}'s${why}`;
}

/** `value` as one word of a shell command, the same in sh, bash and zsh:
 * bare when every character is one no shell treats specially and it does not
 * start with `=` (which zsh expands), else in single quotes. */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9_@%+:,./-][A-Za-z0-9_@%+=:,./-]*$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

/** A branch name as an agent's instructions give it: as it is when a shell
 * takes it bare (`main`, `release/2.4.0`), else quoted, with the word a shell
 * command needs, so that a model never pastes `$(…)` or `#12` bare into one:
 * `"feat#12" (in a shell command: 'feat#12')`. */
export function agentBranchName(name: string): string {
  const word = shellWord(name);
  return word === name ? name : `${shownBranchName(name)} (in a shell command: ${word})`;
}

/** A `$OTTI_ROOT/…` path as an agent's instructions give it: as it is when a
 * shell takes it bare, else with its shell form beside it, `"$OTTI_ROOT"/'…'`,
 * so that a branch's `$(…)` or `'` in the path is never expanded or ends a
 * quote (`agentBranchName`). The file tools take the plain form. */
export function agentRootPath(path: string): string {
  const prefix = "$OTTI_ROOT/";
  if (!path.startsWith(prefix)) return path;
  const rest = path.slice(prefix.length), word = shellWord(rest);
  return word === rest ? path : `${path} (in a shell command: "$OTTI_ROOT"/${word})`;
}

/** The command that prints a branch's checkout on the worker it runs on, its
 * project and branch each one shell word, run with the CLI the reader knows
 * (`cli`, such as `otti`). */
export function checkoutPathCommand(project: string, branch: string, cli: string = "r5dctl"): string {
  return `${cli} -p ${shellWord(project)} -b ${shellWord(branch)} checkout path`;
}

/** `value` as one URL path segment of a link r5d writes into text (an email,
 * a notice, a commit trailer): `encodeURIComponent`, and `! ' ( ) *` too,
 * which Markdown and link detection take for the end of a link. */
export function urlPathSegment(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}
