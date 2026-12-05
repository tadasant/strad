/**
 * Document links: where a share link's FILE actually is, and which pages a
 * caller asked for.
 *
 * A document-sharing viewer is a page that draws a file it fetches from
 * somewhere else, so fetching the viewer gets a JavaScript shell and no
 * document. For a viewer whose file URL is a pure function of its link, the
 * file is fetched instead. Only that: nothing here signs in, solves a
 * challenge, or reaches a file a visitor's browser would not.
 *
 * inHere (`shared.inhere.com`, Fidelity National Financial's document hub,
 * which title companies link every recorded deed, easement and CC&R from) is
 * the one viewer known. Its page runs Apryse WebViewer over a single
 * `fetch(https://sharedapi.inhere.com/documenthub/Documents/{id}/Content)`,
 * which answers with the original file. The page carries a reCAPTCHA call that
 * is commented out; the header it would send goes out empty, and the API does
 * not ask for it.
 */

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const INHERE_API = 'https://sharedapi.inhere.com';

/** The caller named something this tool cannot read. The message is for the caller. */
export class DocumentInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocumentInputError';
  }
}

export interface ResolvedDocument {
  /** What is fetched. */
  fetchUrl: string;
  /** Set when `fetchUrl` is not the URL the caller passed: which viewer, and the link. */
  viewer?: { name: string; link: string };
}

export function inhereContentUrl(id: string): string {
  if (!GUID.test(id)) throw new DocumentInputError(`"${id}" is not an inHere document id.`);
  return `${INHERE_API}/documenthub/Documents/${id.toUpperCase()}/Content`;
}

/**
 * Resolve a caller's URL to the URL of the file. A URL that is not a known
 * viewer's is fetched as it is.
 */
export function resolveDocumentUrl(url: string): ResolvedDocument {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new DocumentInputError(`"${url.slice(0, 200)}" is not a URL.`);
  }
  const host = parsed.hostname.toLowerCase();

  if (host === 'title.inhere.com') {
    throw new DocumentInputError(
      "title.inhere.com is inHere's signed-in title portal, which this tool does not sign in to. " +
        'Each recorded document a title report links to has its own https://shared.inhere.com/?id=… ' +
        'link: pass that one.'
    );
  }
  if (host === 'shared.inhere.com') {
    const id = parsed.searchParams.get('id')?.trim() ?? '';
    if (!GUID.test(id)) {
      throw new DocumentInputError(
        'That shared.inhere.com link carries no document id. A share link looks like ' +
          'https://shared.inhere.com/?id=0F1E2D3C-4B5A-4978-8796-A5B4C3D2E1F0.'
      );
    }
    return { fetchUrl: inhereContentUrl(id), viewer: { name: 'inHere', link: url } };
  }
  return { fetchUrl: parsed.toString() };
}

/**
 * Parse a page selection — "3", "1-4", "2,5,7-9" or "all" — into sorted,
 * de-duplicated 1-based page numbers within `pageCount`.
 */
export function parsePages(spec: string, pageCount: number): number[] {
  const s = spec.trim().toLowerCase();
  if (s === 'all') return Array.from({ length: pageCount }, (_, i) => i + 1);
  const pages = new Set<number>();
  for (const part of s.split(',')) {
    const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part);
    if (!m) {
      throw new DocumentInputError(
        `"${spec}" is not a page selection. Use "3", "1-4", "2,5,7-9" or "all".`
      );
    }
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : Number(m[2]);
    if (from < 1 || to < from) {
      throw new DocumentInputError(`"${part.trim()}" is not a page range. Pages count from 1.`);
    }
    if (to > pageCount) {
      throw new DocumentInputError(
        `The document has ${pageCount} page${pageCount === 1 ? '' : 's'}; "${part.trim()}" is past the end.`
      );
    }
    for (let p = from; p <= to; p++) pages.add(p);
  }
  return [...pages].sort((a, b) => a - b);
}
