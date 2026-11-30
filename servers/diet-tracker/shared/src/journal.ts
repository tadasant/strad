/**
 * The Cooking Journal: a Notion page read with ONE `notion-fetch` call through
 * flow-through, and parsed by rule — there is no model in this server.
 *
 * WHAT `notion-fetch` RETURNS. Notion's hosted MCP server answers with a text
 * item that is either JSON carrying the page as `text`, or that text bare. The
 * page is "Notion-flavored Markdown" inside `<page>` … `<content>` …: a toggle
 * is `<details>` with its title in `<summary>` and its children indented by a
 * tab, and a toggle heading is `## Title {toggle="true"}` with tab-indented
 * children. Both shapes are parsed. The fixture the tests run against
 * (`test/fixtures/cooking-journal.notion-fetch.json`) is REPRESENTATIVE, built
 * from Notion's documented format, not captured from the real page; the first
 * real sync is what proves it (`HACKS.md` #177).
 *
 * THE RULES
 *
 *   - A recipe is a TOP-LEVEL toggle (or toggle heading). Anything else at the
 *     top level — a paragraph, a divider, a plain heading — is not a recipe.
 *   - Its name is the toggle's title with a leading date ("2026-11-02",
 *     "Nov 2", "11/2/26") and a leading people prefix ("Sam & me:",
 *     "w/ Alex -") stripped. The people rule is a guess at the journal's
 *     habits: names joined by &, and, + or a comma, or "w/". A lone name
 *     before a colon is kept as part of the title.
 *   - Its ingredients are the list items after a line that says
 *     "Ingredients" (bold or not, colon or not), up to the next line that is
 *     not a list item. A sub-list under an item ("for the sauce:") is read too.
 *   - "Serves 4", "Recipe for 6", "makes 8 servings" anywhere in it sets the
 *     servings; else there are none, and the recipe computes as 4 and stays
 *     `needs_review` until a person confirms.
 *   - Its id is a hash of its NAME: renaming a recipe in the journal makes a
 *     new one, and the old one stays in the library until archived.
 *   - Its `content_hash` is SHA-256 over the normalised ingredient lines, so
 *     a change to the steps or the notes recomputes nothing.
 */

import { createHash } from "node:crypto";

export interface JournalRecipe {
  /** `rcp_` and 16 hex characters of SHA-256 over the normalised name. */
  id: string;
  name: string;
  /** The title as the journal has it. */
  title: string;
  /** Ingredient lines, list markers stripped, in journal order. */
  lines: string[];
  servings: number | null;
  content_hash: string;
}

export interface ParsedJournal {
  recipes: JournalRecipe[];
  /** Toggles that looked like recipes but had no ingredient list. */
  skipped: string[];
}

/** The page's text out of a `notion-fetch` result: JSON with `text`, or the text bare. */
export function fetchText(raw: string): string {
  const t = raw.trim();
  if (t.startsWith("{")) {
    try {
      const o = JSON.parse(t) as Record<string, unknown>;
      for (const k of ["text", "content", "markdown"]) if (typeof o[k] === "string") return o[k] as string;
    } catch {
      /* not JSON after all */
    }
  }
  return t;
}

/** The `<content>` of a `<page>`, when the text is wrapped in one. */
function pageContent(text: string): string {
  const m = /<content>([\s\S]*?)<\/content>/.exec(text);
  return m ? m[1] : text;
}

export const normalise = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

function hash(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export function recipeId(name: string): string {
  return `rcp_${hash(normalise(name)).slice(0, 16)}`;
}

export function contentHash(lines: readonly string[]): string {
  return hash(lines.map(normalise).join("\n"));
}

const MONTHS = "jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec";
const DATE_PREFIX = new RegExp(
  `^\\s*(?:\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}/\\d{1,2}(?:/\\d{2,4})?|(?:${MONTHS})[a-z]*\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?)\\s*[-–—:|·]?\\s*`,
  "i",
);
/**
 * "Sam & me:", "w/ Alex -", "Sam and Alex —": PEOPLE, so either "w/" or two
 * or three words joined by &, and, + or a comma, before a colon or a dash. A
 * single word before a colon ("Soup: the green one") is part of the name.
 */
const PEOPLE_PREFIX =
  /^\s*(?:w\/\s*[A-Za-z][\w'’]*(?:\s*(?:&|and|,|\+)\s*[A-Za-z][\w'’]*){0,2}|[A-Z][\w'’]*(?:\s*(?:&|and|,|\+)\s*[A-Za-z][\w'’]*){1,2})\s*[:\-–—]\s+/;

export function recipeName(title: string): string {
  let s = title.replace(/\{[^}]*\}\s*$/, "").replace(/[*_`]/g, "").trim();
  s = s.replace(DATE_PREFIX, "");
  const people = PEOPLE_PREFIX.exec(s);
  // Only when what is left still reads as a name.
  if (people && s.slice(people[0].length).trim().length >= 3) s = s.slice(people[0].length);
  return s.trim();
}

const SERVINGS = /\b(?:serves|recipe\s+for|feeds|makes)\s+(\d{1,2})\b|\b(\d{1,2})\s+(?:servings|portions)\b/i;

interface Line {
  depth: number;
  text: string;
}

function lines(block: string): Line[] {
  return block
    .split(/\r?\n/)
    .map((raw) => {
      const m = /^(\t*| *)/.exec(raw)![1];
      const depth = m.includes("\t") ? m.length : Math.floor(m.length / 2);
      return { depth, text: raw.trim() };
    })
    .filter((l) => l.text !== "");
}

const LIST_ITEM = /^(?:[-*+•]|\d+[.)]|\[[ x]\])\s+(?:\[[ x]\]\s+)?/i;
/** "Ingredients", "**Ingredients:**", "### Ingredients" — once heading marks and emphasis are stripped. */
const INGREDIENTS_HEAD = /^ingredients?\s*:?$/i;

/** A toggle's children: its ingredient lines and any servings note. */
function readRecipe(title: string, body: Line[]): JournalRecipe | null {
  const name = recipeName(title);
  if (!name) return null;
  const out: string[] = [];
  let servings: number | null = null;
  let inIngredients = false;
  let listDepth = -1;
  const sm = SERVINGS.exec(title);
  if (sm) servings = Number(sm[1] ?? sm[2]);
  for (const l of body) {
    const text = l.text.replace(/<\/?[a-z][^>]*>/gi, "").trim();
    if (servings === null) {
      const m = SERVINGS.exec(text);
      if (m) servings = Number(m[1] ?? m[2]);
    }
    if (INGREDIENTS_HEAD.test(text.replace(/^#{1,6}\s*/, "").replace(/[*_]/g, "").trim())) {
      inIngredients = true;
      listDepth = -1;
      continue;
    }
    if (!inIngredients) continue;
    if (LIST_ITEM.test(text)) {
      if (listDepth < 0) listDepth = l.depth;
      if (l.depth < listDepth) {
        inIngredients = false;
        continue;
      }
      const item = text.replace(LIST_ITEM, "").replace(/[*_`]/g, "").trim();
      // A sub-heading inside the list ("For the sauce:") is not an ingredient.
      if (item && !/:\s*$/.test(item)) out.push(item);
      continue;
    }
    // The first line that is not a list item ends the ingredients.
    inIngredients = false;
  }
  if (out.length === 0) return null;
  return { id: recipeId(name), name, title, lines: out, servings, content_hash: contentHash(out) };
}

/**
 * Every recipe on the page. Recipes are top-level `<details>` toggles or
 * `{toggle="true"}` headings, read in page order.
 */
export function parseJournal(raw: string): ParsedJournal {
  const all = lines(pageContent(fetchText(raw)));
  const recipes: JournalRecipe[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  const take = (title: string, body: Line[]) => {
    const r = readRecipe(title, body);
    if (!r) {
      const name = recipeName(title);
      if (name) skipped.push(name);
      return;
    }
    if (seen.has(r.id)) {
      skipped.push(`${r.name} (a second toggle with the same name)`);
      return;
    }
    seen.add(r.id);
    recipes.push(r);
  };

  for (let i = 0; i < all.length; i++) {
    const l = all[i];
    if (l.depth !== 0) continue;
    // <details><summary>Title</summary> … </details>
    if (/^<details\b/i.test(l.text)) {
      let title = "";
      const inline = /<summary>([\s\S]*?)<\/summary>/i.exec(l.text);
      let j = i + 1;
      if (inline) title = inline[1];
      else if (j < all.length) {
        const s = /<summary>([\s\S]*?)<\/summary>/i.exec(all[j].text);
        if (s) {
          title = s[1];
          j += 1;
        }
      }
      const body: Line[] = [];
      for (; j < all.length; j++) {
        if (all[j].depth === 0 && /^<\/details>/i.test(all[j].text)) break;
        body.push(all[j]);
      }
      take(title, body);
      i = j;
      continue;
    }
    // ## Title {toggle="true"} with indented children
    const heading = /^#{1,6}\s+(.+?)\s*\{[^}]*toggle="true"[^}]*\}\s*$/.exec(l.text);
    if (heading) {
      const body: Line[] = [];
      let j = i + 1;
      for (; j < all.length && all[j].depth > 0; j++) body.push({ depth: all[j].depth - 1, text: all[j].text });
      take(heading[1], body);
      i = j - 1;
    }
  }
  return { recipes, skipped };
}

// ---------------------------------------------------------------------------
// One ingredient line → a quantity, a unit and a name

export interface ParsedLine {
  quantity: number | null;
  /** A unit nutrition-facts understands (g, oz, cup, tbsp, …) or a count word; "serving" for a bare count. */
  unit: string;
  name: string;
  /** to_taste (salt to taste, a pinch), no_quantity (no amount to scale). */
  flags: string[];
}

const FRACTIONS: Record<string, number> = { "½": 0.5, "⅓": 1 / 3, "⅔": 2 / 3, "¼": 0.25, "¾": 0.75, "⅛": 0.125, "⅜": 0.375, "⅝": 0.625, "⅞": 0.875 };

const UNITS: Array<[RegExp, string]> = [
  [/^(?:g|gr|gram|grams)$/i, "g"],
  [/^(?:kg|kilo|kilos|kilogram|kilograms)$/i, "kg"],
  [/^(?:oz|ounce|ounces)$/i, "oz"],
  [/^(?:lb|lbs|pound|pounds)$/i, "lb"],
  [/^(?:ml|milliliter|milliliters|millilitre|millilitres)$/i, "ml"],
  [/^(?:l|liter|liters|litre|litres)$/i, "l"],
  [/^(?:c|cup|cups)$/i, "cup"],
  [/^(?:tbsp|tbs|tbl|tablespoon|tablespoons|T)$/, "tbsp"],
  [/^(?:tsp|teaspoon|teaspoons|t)$/, "tsp"],
  [/^(?:clove|cloves)$/i, "clove"],
  [/^(?:slice|slices)$/i, "slice"],
  [/^(?:can|cans|tin|tins)$/i, "can"],
  [/^(?:large|medium|small)$/i, "$&"],
  [/^(?:stalk|stalks)$/i, "stalk"],
  [/^(?:bunch|bunches)$/i, "bunch"],
  [/^(?:head|heads)$/i, "head"],
  [/^(?:sprig|sprigs)$/i, "sprig"],
  [/^(?:fillet|fillets)$/i, "fillet"],
];

function amount(s: string): number | null {
  const t = s.trim();
  for (const [ch, v] of Object.entries(FRACTIONS)) {
    if (t.endsWith(ch)) {
      const whole = t.slice(0, -1).trim();
      if (whole === "") return v;
      const w = Number(whole);
      return Number.isFinite(w) ? w + v : null;
    }
  }
  let m = /^(\d+)\s+(\d+)\/(\d+)$/.exec(t);
  if (m) return Number(m[1]) + Number(m[2]) / Number(m[3]);
  m = /^(\d+)\/(\d+)$/.exec(t);
  if (m) return Number(m[1]) / Number(m[2]);
  m = /^(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)$/.exec(t);
  if (m) return (Number(m[1]) + Number(m[2])) / 2; // "2-3": the middle
  const n = Number(t);
  return Number.isFinite(n) && t !== "" ? n : null;
}

const AMOUNT = "(\\d+\\s+\\d+/\\d+|\\d+/\\d+|\\d+(?:\\.\\d+)?\\s*[-–]\\s*\\d+(?:\\.\\d+)?|\\d*\\s*[½⅓⅔¼¾⅛⅜⅝⅞]|\\d+(?:\\.\\d+)?)";

export function parseLine(line: string): ParsedLine {
  let s = line.replace(/\([^)]*\)/g, (m) => (/\d\s*(?:oz|g|ml)\b/i.test(m) ? m : " ")).replace(/\s+/g, " ").trim();
  // "Salt to taste", "a pinch of pepper", "olive oil for frying"
  if (/\b(?:to taste|as needed|for (?:frying|serving|garnish)|pinch|dash|splash)\b/i.test(s) && !new RegExp(`^${AMOUNT}\\s*(?:g|kg|oz|lb|ml|cup|cups|tbsp|tsp)\\b`, "i").test(s)) {
    return { quantity: null, unit: "", name: cleanName(s.replace(/\b(?:to taste|as needed)\b/gi, "")), flags: ["to_taste"] };
  }
  const m = new RegExp(`^${AMOUNT}\\s*(.*)$`).exec(s);
  if (!m) return { quantity: null, unit: "", name: cleanName(s), flags: ["no_quantity"] };
  let quantity = amount(m[1]);
  let rest = m[2].trim();
  // "1 (14 oz) can tomatoes": the can's weight is the amount.
  const can = /^\((\d+(?:\.\d+)?)\s*(oz|g|ml)\)\s*(?:can|cans|tin|tins|jar|jars|package|packages|pkg)?\s*(.*)$/i.exec(rest);
  if (can && quantity !== null) {
    return { quantity: quantity * Number(can[1]), unit: can[2].toLowerCase(), name: cleanName(can[3]), flags: [] };
  }
  // "200g pasta" splits as "200" + "g pasta"
  const word = /^([A-Za-z]+)\.?\b\s*(?:of\s+)?(.*)$/.exec(rest);
  let unit = "serving";
  if (word) {
    const hit = UNITS.find(([re]) => re.test(word[1]));
    if (hit) {
      unit = hit[1] === "$&" ? word[1].toLowerCase() : hit[1];
      rest = word[2];
    }
  }
  if (unit === "kg") { unit = "g"; quantity = quantity === null ? null : quantity * 1000; }
  if (unit === "l") { unit = "ml"; quantity = quantity === null ? null : quantity * 1000; }
  const name = cleanName(rest);
  if (quantity === null || !(quantity > 0)) return { quantity: null, unit: "", name, flags: ["no_quantity"] };
  return { quantity: Math.round(quantity * 1000) / 1000, unit, name, flags: [] };
}

/** "garlic, minced" → "garlic"; "of flour" → "flour". The words nutrition-facts matches on. */
function cleanName(s: string): string {
  return s
    .replace(/^(?:of|a|an)\s+/i, "")
    .replace(/,\s*(?:minced|diced|chopped|sliced|grated|crushed|peeled|divided|optional|finely.*|roughly.*|thinly.*|to taste.*|at room temperature.*)$/i, "")
    .replace(/\s+/g, " ")
    .replace(/[.,;:\s]+$/, "")
    .trim();
}
