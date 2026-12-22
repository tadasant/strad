/**
 * The header core names the GATEWAY slug in, on every request it proxies to
 * a supplementary image: `/mcp`, uploads and downloads. The other end is `PUBLIC_SLUG_HEADER` in core's
 * `src/gateway/registry.ts`; `test/public-slug.test.ts` there holds the two to
 * one spelling.
 *
 * Trusted because every route that reads it is behind the internal token, and
 * core sets it itself: nothing a client sends to `/mcp` reaches this header.
 */
export const PUBLIC_SLUG_HEADER = "x-strad-slug";
