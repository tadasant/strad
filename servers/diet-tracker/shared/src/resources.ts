/**
 * The diet-tracker app, served as an MCP App resource (SEP-1865).
 *
 * ONE self-contained HTML document, `ui/app.html` (next to `src/`, read on
 * first use), with `ui/pure.js` inlined at its placeholder: inline CSS and JS,
 * nothing loaded from the network. strad's console renders it at
 * `/apps/diet-tracker` in a sandboxed, opaque-origin frame behind its Google
 * sign-in. Every read and write the page makes is a `tools/call` over the host
 * bridge to this server's own tools, so the app gives a person nothing the
 * tools do not already give them.
 *
 * Always on, unlike good-eggs' app, which only appears for a client that
 * advertises the extension: this server is new, so there is no byte-identical
 * surface to keep for older clients, and the one thing a client that does not
 * render apps sees is an extra `_meta` key on `get_day` and one resource.
 */

import { readFileSync } from "node:fs";

export const APP_URI = "ui://diet-tracker/app";
export const MCP_APP_MIME = "text/html;profile=mcp-app";
/** The tool whose `_meta.ui.resourceUri` names the app: the console calls it to open the page. */
export const APP_TOOL = "get_day";

/** Where `ui/pure.js` is inlined. One file, so the unit tests load the same code the page runs. */
export const PURE_PLACEHOLDER = "/*@@PURE@@*/";

/** `_meta` on `get_day`: the finalized nested key, and the deprecated flat one hosts still read. */
export function appToolMeta(): Record<string, unknown> {
  return { ui: { resourceUri: APP_URI }, "ui/resourceUri": APP_URI };
}

/**
 * `_meta` on a tool only the app calls (`search_food_database`,
 * `estimate_food`): `visibility: ["app"]`. An MCP Apps host keeps it out of
 * the model's view; strad's own `/mcp` lists it anyway, and calling it from an
 * agent is harmless — it only reads.
 */
export function appOnlyMeta(): Record<string, unknown> {
  return { ui: { visibility: ["app"] } };
}

let html: string | undefined;

export function appHtml(): string {
  if (html === undefined) {
    const page = readFileSync(new URL("../ui/app.html", import.meta.url), "utf8");
    if (!page.includes(PURE_PLACEHOLDER)) throw new Error(`ui/app.html has no ${PURE_PLACEHOLDER} placeholder for ui/pure.js`);
    const pure = readFileSync(new URL("../ui/pure.js", import.meta.url), "utf8");
    html = page.replace(PURE_PLACEHOLDER, () => pure);
  }
  return html;
}

export const APP_LIST_ENTRY = {
  uri: APP_URI,
  name: "app",
  title: "Diet tracker",
  description:
    "The macro diary as a phone-first app: today's protein, carbs, fat and alcohol against the goal, " +
    "one-tap re-logging of usual foods and yesterday's meals, an Add sheet over the library, entry editing " +
    "with Undo, and the goal editor.",
  mimeType: MCP_APP_MIME,
};

export function readApp(uri: string) {
  if (uri !== APP_URI) return null;
  return { contents: [{ uri: APP_URI, mimeType: MCP_APP_MIME, text: appHtml() }] };
}
