/** Addresses of pages in the results of browser actions.
 *
 * A result says which page a tab shows with its address up to the first `?` or
 * `#`, and `…` for what follows: `https://www.youtube.com/watch?…`. The rest
 * can be long and is seldom needed. An agent that needs it reads it from the
 * page with a script (`return location.href`), as the tools' descriptions say.
 *
 * Everything else goes by the whole address: what navigates, waits for an
 * address or tells whether it changed, and what the user sees of their tabs. */

const REST = "…";
/** A `data:` address holds the page itself, after its type. */
const EMBEDDED = /^(?:view-source:)?data:[^,]*,/i;

/** A page's address as results name it. A tab that is still opening its first
 * page has none (""). */
export function pageAddress(address: string): string {
  const url = address.replace(/^((?:[a-z][a-z0-9+.-]*:)+\/\/)[^/?#]*@/i, "$1");
  const end = EMBEDDED.exec(url)?.[0].length ?? url.search(/[?#]/) + 1;
  return end && end < url.length ? url.slice(0, end) + REST : url;
}

/** Chrome gives a page without a title its address as one, without `http://`. */
const ADDRESS_AS_TITLE = /^(?:(?:view-source:)?data:|(?:[a-z][a-z0-9+.-]*:)+\/\/|(?:localhost|\[[\da-f:.]+\]|[^\s/?#]+\.[^\s/?#.]+|[^\s/?#:]+(?=:\d))(?::\d+)?\/)/i;

/** A tab's title as results name it: one that is an address, as an address. */
export function pageTitle(title: string): string {
  return ADDRESS_AS_TITLE.test(title) ? pageAddress(title) : title;
}

/** A tab as results name it. */
export function tabInResult<T extends { url: string; title?: string }>(tab: T): T {
  return { ...tab, url: pageAddress(tab.url), ...(tab.title === undefined ? {} : { title: pageTitle(tab.title) }) };
}

/** Refuses an address copied from a result: it opens, and matches, another
 * page than the one it names. */
export function assertWholeAddress(address: unknown): void {
  if (typeof address === "string" && /[?#]…$/.test(address))
    throw new Error(
      "This address was shortened: … stands for what follows its ? or #. Read the whole address with browser_run_js (return location.href) in the tab that shows the page. To wait for it, end the URL glob in ** instead.",
    );
}
