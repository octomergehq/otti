import type { Frame, Page } from "playwright-core";

/** Chrome shows a PDF in its PDF viewer, a component extension with
 * this fixed ID. The PDF's own document (the tab's, or an iframe's or
 * embed's) holds the viewer's frame in a shadow root that page outlines
 * cannot enter, and the viewer draws the document in a plugin frame of its
 * own, whose text is in no DOM. */
const PDF_VIEWER_URL = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/";

export function isPdfViewerFrame(frame: Frame): boolean {
  return frame.url().startsWith(PDF_VIEWER_URL);
}

/** The PDF viewer of a tab whose own document is a PDF. A PDF that a page
 * embeds has its viewer one frame further down. */
export function tabPdfViewer(page: Page): Frame | undefined {
  return page.mainFrame().childFrames().find(isPdfViewerFrame);
}

/** Whether the tab's own document is a PDF, before or without its viewer:
 * the viewer loads after the tab's navigation has finished. */
export async function isPdfTab(page: Page): Promise<boolean> {
  return await page.evaluate(() => document.contentType === "application/pdf").catch(() => false);
}

/** How agents read and save a PDF, for results that show one. */
export const PDF_TAB_NOTE =
  "This tab shows a PDF in Chrome's PDF viewer: the outline lists the viewer's controls (page number, zoom, Download, Print, page thumbnails), not the document's text. Read its pages with browser_screenshot, moving between them with the page number box or by scrolling over the document, or save the PDF itself with browser_export_page format pdf and read the file on a worker, for example with pdftotext.";
export const EMBEDDED_PDF_NOTE =
  'The page shows a PDF in Chrome\'s PDF viewer ("PDF viewer" in the outline): the outline lists the viewer\'s controls, not the document\'s text. Read it with browser_screenshot, or save it: open its address (the src of its iframe or embed, which browser_inspect shows) in a tab and use browser_export_page format pdf there.';
export const PDF_LOADING_NOTE =
  "Chrome's PDF viewer is still loading the PDF: its controls (page number, zoom, Download, Print) appear once it has. Read the page again in a moment, or take a screenshot.";
