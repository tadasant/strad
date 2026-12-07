/**
 * Everything this server needs to know about WHERE things are.
 *
 * THIS SERVER HOLDS NO CREDENTIAL OF ITS OWN. Its diary is a Google Sheet, read
 * and written by calling another strad slug (a `google-sheets` mount holding
 * one Google account) through strad core's flow-through endpoint,
 * `${STRAD_CORE_URL}/_strad/reach/diet-tracker/mcp`, authenticated with the
 * component token core already gives every bundle container
 * (`STRAD_INTERNAL_TOKEN`). The grant itself — which tools, which spreadsheet
 * id pinned — is the slug's `reaches:` in the checked-in config. The food
 * database is a second grant on the same endpoint, onto the `nutrition-facts`
 * slug (`DIET_TRACKER_NUTRITION_SLUG`), and the Cooking Journal a third, onto a
 * Notion slug (`DIET_TRACKER_NOTION_SLUG`) with the page id
 * (`DIET_TRACKER_JOURNAL_PAGE_ID`) pinned. Both work with either store.
 *
 * The two variables core injects are read LAZILY, on the first call that needs
 * the sheet or the database. A container without them still lists its tools; every call then
 * fails naming the variable.
 *
 * `DIET_TRACKER_STORE=memory` swaps the sheet for process memory: what staging,
 * the tests and a local harness run. It is not durable — a restart is an empty
 * diary — and every result says so.
 */

/** Thrown when the environment cannot support a request. Never wraps a value. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/**
 * This server's slug, and therefore the `<slug>` in core's
 * `/_strad/reach/<slug>/mcp`. It must match the slug in the deployment's config
 * and the mount path in `servers/bundle/host/src/index.ts`.
 */
export const SLUG = "diet-tracker";

type Env = Readonly<Record<string, string | undefined>>;

export const ENV = {
  store: "DIET_TRACKER_STORE",
  spreadsheetId: "DIET_TRACKER_SPREADSHEET_ID",
  sheetsSlug: "DIET_TRACKER_SHEETS_SLUG",
  nutritionSlug: "DIET_TRACKER_NUTRITION_SLUG",
  notionSlug: "DIET_TRACKER_NOTION_SLUG",
  scaleSlug: "DIET_TRACKER_SCALE_SLUG",
  journalPageId: "DIET_TRACKER_JOURNAL_PAGE_ID",
  timeZone: "DIET_TRACKER_TZ",
  coreUrl: "STRAD_CORE_URL",
  token: "STRAD_INTERNAL_TOKEN",
} as const;

export const DEFAULT_SHEETS_SLUG = "google-sheets-tadas-tadasant-rw";
export const DEFAULT_TIME_ZONE = "America/Los_Angeles";
/** The nutrition-facts slug the food-database tools reach (`nutrition.ts`). */
export const DEFAULT_NUTRITION_SLUG = "nutrition-facts";

export function nutritionSlug(env: Env): string {
  return read(env, ENV.nutritionSlug) ?? DEFAULT_NUTRITION_SLUG;
}

/** The Notion slug the recipe sync reaches (`recipes.ts`). */
export const DEFAULT_NOTION_SLUG = "notion-t3s-marketing";

/**
 * The smart-scale slug the body log syncs from (`scale.ts`): a `yunmai` slug,
 * reached through a fourth grant, onto its one read. No default: unset, there
 * is no scale and `get_body` reads the sheet alone.
 */
export function scaleSlug(env: Env): string | undefined {
  return read(env, ENV.scaleSlug);
}

export function notionSlug(env: Env): string {
  return read(env, ENV.notionSlug) ?? DEFAULT_NOTION_SLUG;
}

/** The Cooking Journal's page id. No default: it is the deployment's, and the grant pins it. */
export function journalPageId(env: Env): string {
  const id = read(env, ENV.journalPageId);
  if (!id) {
    throw new ConfigError(
      `${ENV.journalPageId} is not set, so there is no Cooking Journal to sync recipes from. Set it to the ` +
        `journal page's id — the same string the slug's reaches: grant pins as notion-fetch's id. Recipes can ` +
        `still be added by hand with save_recipe.`,
    );
  }
  if (!/^[0-9a-f-]{32,36}$/i.test(id)) {
    throw new ConfigError(`${ENV.journalPageId} must be a bare Notion page id (32 hex digits, dashes allowed), not a URL.`);
  }
  return id;
}

export type StoreKind = "sheet" | "memory";

function read(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v ? v : undefined;
}

export function storeKind(env: Env): StoreKind {
  const v = read(env, ENV.store)?.toLowerCase();
  if (v === undefined || v === "sheet") return "sheet";
  if (v === "memory") return "memory";
  throw new ConfigError(`${ENV.store} is ${JSON.stringify(v)}; it must be "sheet" (the default) or "memory".`);
}

/** Where the sheet is. Needs no secret. */
export interface SheetTargets {
  spreadsheetId: string;
  sheetsSlug: string;
}

export function loadSheetTargets(env: Env): SheetTargets {
  const spreadsheetId = read(env, ENV.spreadsheetId);
  if (!spreadsheetId) {
    throw new ConfigError(
      `${ENV.spreadsheetId} is not set, so this server has no diary to read. Set it to the ` +
        `BARE spreadsheet id (never a URL: the reach grant pins spreadsheet_id to exactly that ` +
        `string), or set ${ENV.store}=memory for a diary that lives in process memory.`,
    );
  }
  if (spreadsheetId.includes("/")) {
    throw new ConfigError(
      `${ENV.spreadsheetId} looks like a URL. Use the bare id between /d/ and /edit: the reach ` +
        `grant pins spreadsheet_id to that exact string and refuses any other form.`,
    );
  }
  return { spreadsheetId, sheetsSlug: read(env, ENV.sheetsSlug) ?? DEFAULT_SHEETS_SLUG };
}

/** How to reach core. Needs the injected token, so it can throw. */
export interface ReachConfig {
  endpoint: URL;
  token: string;
}

export function loadReachConfig(env: Env): ReachConfig {
  const base = read(env, ENV.coreUrl);
  const token = read(env, ENV.token);
  const missing = [!base && ENV.coreUrl, !token && ENV.token].filter(Boolean);
  if (missing.length > 0) {
    throw new ConfigError(
      `${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not set, so this server ` +
        `cannot reach its sheet or the food database. strad core injects both into every bundle container; their ` +
        `absence means this is not running inside a strad deployment. Retrying will not help.`,
    );
  }
  let endpoint: URL;
  try {
    endpoint = new URL(`${base!.replace(/\/+$/, "")}/_strad/reach/${SLUG}/mcp`);
  } catch {
    throw new ConfigError(`${ENV.coreUrl} is not a URL.`);
  }
  return { endpoint, token: token! };
}

export function timeZone(env: Env): string {
  const tz = read(env, ENV.timeZone) ?? DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw new ConfigError(`${ENV.timeZone} is ${JSON.stringify(tz)}, which is not an IANA time zone.`);
  }
  return tz;
}

/**
 * What is missing for this mount to serve, by variable name. Empty means
 * configured. The bundle host marks the mount degraded while it is not.
 */
export function missingConfig(env: Env): string[] {
  let kind: StoreKind;
  try {
    kind = storeKind(env);
  } catch {
    return [ENV.store];
  }
  // A value that is present but unusable is as missing as an absent one.
  const bad = (name: string, check: () => unknown) => {
    try {
      check();
      return false;
    } catch {
      return true;
    }
  };
  const out: string[] = [];
  if (kind === "sheet") {
    out.push(...[ENV.spreadsheetId, ENV.coreUrl, ENV.token].filter((n) => !read(env, n)));
    if (read(env, ENV.spreadsheetId) && bad(ENV.spreadsheetId, () => loadSheetTargets(env))) out.push(ENV.spreadsheetId);
  }
  if (bad(ENV.timeZone, () => timeZone(env))) out.push(ENV.timeZone);
  return out;
}
