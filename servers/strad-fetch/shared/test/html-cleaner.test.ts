import { describe, expect, it } from 'vitest';

import { HtmlCleaner } from '../src/clean/html-cleaner.js';

// jsdom and parse5 parse every page this server cleans, and every page is
// untrusted. The cleaner falls back to the RAW page when the parse throws, so a
// jsdom that no longer works here reads as a page that came back uncleaned.
describe('HtmlCleaner', () => {
  const cleaner = new HtmlCleaner(100_000);
  const url = 'https://example.com/';

  it('turns a page into Markdown, and keeps none of its markup', async () => {
    const out = await cleaner.clean(
      '<html><body><main><h1>Title</h1><p>a &amp; b 😀</p>' +
        '<ul><li>one<li>two</ul><a href="https://example.com/x">link</a>' +
        '</main></body></html>',
      url
    );
    expect(out).toContain('# Title');
    expect(out).toContain('a & b 😀');
    expect(out).toContain('- one');
    expect(out).toContain('[link](https://example.com/x)');
    expect(out).not.toMatch(/<\w/);
  });

  // parse5 before 8.1.1 throws on two low surrogates in a row
  // (GHSA-wp8c-jm64-5g84), and the fallback then returns the page as it came.
  // The absence of markup is what says the page was parsed.
  it('cleans a page that holds consecutive low surrogates', async () => {
    const out = await cleaner.clean(
      '<main><p>\udc00\udc00</p><p>end</p></main>',
      url
    );
    expect(out).toContain('end');
    expect(out).not.toMatch(/<\w/);
  });
});
