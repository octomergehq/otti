import { createHash } from "node:crypto";
import type { SnapshotInput } from "./snapshot-input";
import type { SnapshotDocument } from "./password-safe-snapshot";
import { snapshotLine } from "./snapshot-line";

type Node = { line: string; key: string; ref?: string; children: Node[]; parent?: Node; framePath: string[] };
function outline(document: SnapshotDocument) {
  const roots: Node[] = [],
    stack: { indent: number; node: Node }[] = [],
    refs = new Map<string, Node>();
  const frames = new Map(document.frames.map((frame) => [frame.ref, frame.path]));
  for (const line of document.text.split("\n").filter(Boolean)) {
    const indent = line.length - line.trimStart().length;
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
    const parent = stack.at(-1)?.node;
    // A real ref is a trailing key attribute, never content inside a name/value.
    const { key, ref } = snapshotLine(line);
    const node: Node = {
      line: line.trimStart(),
      key,
      ref,
      children: [],
      parent,
      framePath: parent?.ref && frames.has(parent.ref) ? frames.get(parent.ref)! : (parent?.framePath ?? []),
    };
    (parent?.children ?? roots).push(node);
    if (ref) refs.set(ref, node);
    stack.push({ indent, node });
  }
  return { roots, refs };
}

/** Output budgets operate on a single full, password-safe observation. Active
 * branches are moved, never copied, so a ref appears once with one state. */
export function renderSnapshot(document: SnapshotDocument, input: SnapshotInput) {
  const { roots, refs } = outline(document);
  const canonicalTarget = (target: SnapshotInput["scope"]) =>
    target && Object.fromEntries(Object.entries({ exact: true, ...target }).sort(([a], [b]) => a.localeCompare(b)));
  const snapshotId = createHash("sha256")
    .update(
      JSON.stringify({
        text: document.text,
        scope: canonicalTarget(input.scope),
        query: canonicalTarget(input.query),
        frames: input.frames,
        matches: document.matchRefs.slice().sort(),
        matchCount: document.matchCount,
        unavailable: document.unavailableFrames.slice().sort(),
      }),
    )
    .digest("hex");
  const targetScope = input.query ? "matches" : input.scope || input.frames.length ? "subtree" : "document";
  const failure =
    document.scopeMatchCount !== undefined && document.scopeMatchCount !== 1
      ? {
          code: document.scopeMatchCount ? "ambiguous_snapshot_scope" : "snapshot_scope_not_found",
          error: `Scope matched ${document.scopeMatchCount} elements. Use query to inspect matches, then choose a unique scope/ref.`,
          scopeMatchCount: document.scopeMatchCount,
        }
      : input.snapshotId && input.snapshotId !== snapshotId
        ? { code: "snapshot_changed", error: "The observation changed. Restart the search at offset 0; old offsets are not reused." }
        : undefined;
  const context = { frameContext: input.frames, scope: input.scope ?? null };
  if (failure) return { ...failure, ...context, text: "", complete: false, truncated: false, snapshotId };

  const queryRefs = new Set(document.matchRefs);
  // Source order, independent of concurrently captured child frame timing.
  const allMatches = [...refs.values()].filter((node) => node.ref && queryRefs.has(node.ref));
  const priorities = new Set(document.priorityRefs);
  const priorityNodes = [...refs.values()].filter((node) => node.ref && priorities.has(node.ref));
  const hasPriorityAncestor = (node: Node) => {
    for (let parent = node.parent; parent; parent = parent.parent) if (parent.ref && priorities.has(parent.ref)) return true;
    return false;
  };
  const promoted = new Set(priorityNodes.filter((node) => !hasPriorityAncestor(node)));
  const lines: string[] = [],
    planned: string[] = [],
    selected = new Set<Node>();
  let depthOmitted = 0,
    characterLimited = false,
    returnedMatches = 0;
  let length = 0;
  const count = (node: Node): number => (selected.has(node) ? 0 : 1 + node.children.reduce((sum, child) => sum + count(child), 0));
  const emit = (line: string) => {
    if (characterLimited) return false;
    const size = line.length + (lines.length ? 1 : 0);
    if (length + size > input.maxChars) {
      characterLimited = true;
      return false;
    }
    lines.push(line);
    length += size;
    return true;
  };
  const visit = (node: Node, depth: number, limit: number | undefined, relocated: boolean): void => {
    if (selected.has(node) || (!relocated && promoted.has(node))) return;
    if (limit !== undefined && depth > limit) {
      depthOmitted += count(node);
      return;
    }
    planned.push(`${"  ".repeat(depth)}${node.line}`);
    selected.add(node);
    for (const child of node.children) visit(child, depth + 1, limit, relocated);
  };
  if (input.query) {
    for (const node of allMatches.slice(input.offset, input.offset + input.limit)) {
      // Search returns compact match rows. Read the chosen ref as scope for its
      // full subtree; parent matches do not consume nested match pagination.
      const frame = node.framePath.length ? ` [frame-path=${node.framePath.join("/")}]` : "";
      // Omit inline values as well as descendants: a long textbox value must
      // not prevent discovering its ref. Scope the match to inspect its value.
      const row = node.key + frame;
      const escaped = `'${row.replaceAll("'", "''")}'`;
      if (!emit(`- ${escaped}`)) break;
      returnedMatches++;
    }
  } else {
    for (const node of promoted) {
      if (node.framePath.length) planned.push(`# Active frame: ${node.framePath.join(" / ")}`);
      visit(node, 0, undefined, true);
    }
    for (const node of roots) visit(node, 0, input.depth, false);
    for (const line of planned) if (!emit(line)) break;
  }
  const unrepresentedMatches = Math.max(0, document.matchCount - allMatches.length);
  const nextOffset = input.query && input.offset + returnedMatches < allMatches.length ? input.offset + returnedMatches : null;
  const complete =
    !depthOmitted &&
    !characterLimited &&
    !document.unavailableFrames.length &&
    (!input.query || (!unrepresentedMatches && nextOffset === null && input.offset === 0));
  const notes: string[] = [];
  if (depthOmitted)
    notes.push(`${depthOmitted} outline lines omitted by depth ${input.depth}. Read a scope/ref, search with query, or omit depth.`);
  if (characterLimited)
    notes.push(
      `Output limited to ${input.maxChars} characters. Narrow scope/query or raise maxChars; scrolling does not recover clipped whole-document content.`,
    );
  if (document.unavailableFrames.length)
    notes.push("Some frames disappeared or were unavailable during capture; refresh before treating the observation as complete.");
  if (unrepresentedMatches)
    notes.push(`${unrepresentedMatches} matching elements have no rendered ref. Narrow the selector and read that unique scope.`);
  if (nextOffset !== null)
    notes.push(`Continue query with offset ${nextOffset} and this snapshotId. A changed observation requires restarting the search.`);
  return {
    text: lines.join("\n"),
    snapshotId,
    complete,
    ...context,
    truncated: depthOmitted > 0 || characterLimited || nextOffset !== null,
    completeness: {
      scope: targetScope,
      depthLimit: input.depth ?? null,
      depthOmittedLines: depthOmitted,
      characterLimited,
      unavailableFrames: document.unavailableFrames,
      ...(input.query ? { unrepresentedMatches } : {}),
    },
    ...(input.query ? { matchCount: document.matchCount, returnedMatches, offset: input.offset, nextOffset } : {}),
    ...(notes.length ? { note: notes.join(" ") } : {}),
  };
}
