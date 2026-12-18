/** Decode the key of a line rendered by the pinned Playwright ARIA adapter.
 * Names can quote the entire YAML key; values can contain arbitrary ref-like
 * text, so neither a substring search nor the first bracket identifies a ref. */
export function snapshotLine(line: string): { key: string; ref?: string; role: string } {
  const value = line.trimStart().replace(/^- /, "");
  const key = value.startsWith("'") ? (/^'((?:[^']|'')*)'/.exec(value)?.[1]?.replaceAll("''", "'") ?? "") : value.split(/: |:$/)[0]!;
  const ref = /\[ref=((?:f\d+)?e\d+)\](?: \[cursor=pointer\])?(?: \[box=[-\d,.]+\])?$/.exec(key)?.[1];
  return { key, ref, role: key.split(" ")[0]! };
}
