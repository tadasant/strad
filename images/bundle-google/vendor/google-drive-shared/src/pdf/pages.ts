/**
 * Page selections. The same spelling as strad-fetch's `read_document`
 * (`servers/strad-fetch/shared/src/documents/links.ts`), so an agent that knows
 * one knows the other.
 */

/** "3", "1-4", "2,5,7-9" or "all", as sorted 1-based page numbers. Throws a message for the caller. */
export function parsePages(spec: string, pageCount: number): number[] {
  const s = spec.trim().toLowerCase();
  if (s === 'all') return Array.from({ length: pageCount }, (_, i) => i + 1);
  const pages = new Set<number>();
  for (const part of s.split(',')) {
    const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part);
    if (!m) throw new Error(`pages="${spec}" is not a page selection. Use "3", "1-4", "2,5,7-9" or "all".`);
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : Number(m[2]);
    if (from < 1 || to < from) throw new Error(`"${part.trim()}" is not a page range. Pages count from 1.`);
    if (to > pageCount) {
      throw new Error(`The PDF has ${pageCount} page${pageCount === 1 ? '' : 's'}; "${part.trim()}" is past the end.`);
    }
    for (let p = from; p <= to; p++) pages.add(p);
  }
  return [...pages].sort((a, b) => a - b);
}

/** [1,2,3,5] → "1-3,5" */
export function formatPages(pages: number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < pages.length; ) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === pages[j] + 1) j++;
    parts.push(i === j ? `${pages[i]}` : `${pages[i]}-${pages[j]}`);
    i = j + 1;
  }
  return parts.join(',');
}
