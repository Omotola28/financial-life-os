import type { PdfPage } from "./statement";

/** The parts of pdfjs-dist used here, so the browser and Node (tests) builds can both be passed in. */
type PdfJs = {
  getDocument: (src: { data: Uint8Array; password?: string; isEvalSupported?: boolean }) => {
    promise: Promise<{
      numPages: number;
      getPage(n: number): Promise<{
        view: number[];
        getTextContent(): Promise<{ items: unknown[] }>;
        cleanup(): void;
      }>;
    }>;
    destroy(): Promise<void>;
  };
};

export class PdfPasswordError extends Error {
  constructor(public readonly incorrect: boolean) {
    super(incorrect ? "That password didn't open the PDF." : "This PDF is password-protected.");
  }
}

/** Positioned text of every page, with y measured from the top of the page. */
export async function extractPages(pdfjs: PdfJs, data: Uint8Array, password?: string): Promise<PdfPage[]> {
  const task = pdfjs.getDocument({ data, password, isEvalSupported: false });
  let doc;
  try {
    doc = await task.promise;
  } catch (e) {
    await task.destroy().catch(() => {});
    const err = e as { name?: string; code?: number };
    // PasswordResponses: 1 = NEED_PASSWORD, 2 = INCORRECT_PASSWORD
    if (err?.name === "PasswordException") throw new PdfPasswordError(err.code === 2);
    throw new Error("This file couldn't be opened as a PDF.");
  }
  try {
    const pages: PdfPage[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const top = page.view[3];
      const content = await page.getTextContent();
      const items: PdfPage = [];
      for (const raw of content.items) {
        const it = raw as { str?: string; transform?: number[]; width?: number; height?: number };
        if (typeof it.str !== "string" || !it.transform) continue;
        const [, , c, d, e, f] = it.transform;
        items.push({ str: it.str, x: e, y: top - f, w: it.width ?? 0, h: it.height || Math.hypot(c, d) || 8 });
      }
      pages.push(items);
      page.cleanup();
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

/** Browser entry point: loads pdf.js on demand so it isn't in the main bundle. */
export async function extractPagesInBrowser(file: File, password?: string): Promise<PdfPage[]> {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
  return extractPages(pdfjs as unknown as PdfJs, new Uint8Array(await file.arrayBuffer()), password);
}
