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

/** Whole month names and their abbreviations, and nothing longer: "Octopus 2 ways" is not October. */
const MONTHS =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const DATE_PREFIX = new RegExp(
  `^\\s*(?:\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}/\\d{1,2}(?:/\\d{2,4})?|(?:${MONTHS})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?\\b(?:,?\\s+\\d{4})?)\\s*[-–—:|·]?\\s*`,
  "i",
);
/**
 * "Sam & me:", "me and Alex -", "w/ Alex —": PEOPLE. Stripped only when it
 * says so — "w/", or a "me"/"us" among names joined by &, and, + or a comma
 * — because a guess any looser eats real names ("Rice and Beans: weeknight
 * version", "Sandwich: club"). "Sam & Alex: Tacos" keeps its prefix; a wrong
 * name is cheaper than a lost one.
 */
const NAME = "[A-Z][a-z'’]+|me|us";
const JOIN = "\\s*,\\s*|\\s+(?:&|and|\\+)\\s+";
const PEOPLE_PREFIX = new RegExp(
  `^\\s*(?:w\\/\\s*(?:${NAME})(?:(?:${JOIN})(?:${NAME})){0,2}|(?=[^:\\-–—]*\\b(?:me|us)\\b)(?:${NAME})(?:(?:${JOIN})(?:${NAME})){1,2})\\s*[:\\-–—]\\s+`,
);

export function recipeName(title: string): string {
  let s = title.replace(/\{[^}]*\}\s*$/, "").replace(/[*_`]/g, "").trim();
  s = s.replace(DATE_PREFIX, "");
  const people = PEOPLE_PREFIX.exec(s);
  // Only when what is left still reads as a name.
  if (people && s.slice(people[0].length).trim().length >= 3) s = s.slice(people[0].length);
  return s.trim();
}

/** "Serves 4", "Recipe for 6", "feeds 8", "makes 8 servings" — never a bare "makes 2 cups". */
const SERVINGS = /\b(?:serves|recipe\s+for|feeds)\s+(\d{1,2})\b|\b(\d{1,2})\s+(?:servings|portions)\b/i;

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
const NUMBERED = /^\d+[.)]\s+/;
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
  /** Whether the list is numbered: a switch from bullets to numbers is the steps starting. */
  let numbered: boolean | null = null;
  const sm = SERVINGS.exec(title);
  if (sm) servings = Number(sm[1] ?? sm[2]);
  for (const l of body) {
    const text = l.text.replace(/<\/?[a-z][^>]*>/gi, "").trim();
    const plain = text.replace(/^#{1,6}\s*/, "").replace(/[*_]/g, "").trim();
    if (INGREDIENTS_HEAD.test(plain)) {
      inIngredients = true;
      listDepth = -1;
      numbered = null;
      continue;
    }
    if (inIngredients && LIST_ITEM.test(text)) {
      if (listDepth < 0) listDepth = l.depth;
      const isNumbered = NUMBERED.test(text);
      if (l.depth < listDepth || (l.depth === listDepth && numbered !== null && isNumbered !== numbered)) {
        inIngredients = false;
      } else {
        if (l.depth === listDepth) numbered ??= isNumbered;
        const item = text.replace(LIST_ITEM, "").replace(/[*_`]/g, "").trim();
        // A sub-heading inside the list ("For the sauce:") is not an ingredient.
        if (item && !/:\s*$/.test(item)) out.push(item);
        continue;
      }
    } else if (inIngredients && /:\s*$/.test(plain) && !INGREDIENTS_HEAD.test(plain) && plain.split(/\s+/).length <= 5) {
      // "**For the sauce:**" between list items: a sub-heading; the list goes on.
      continue;
    } else if (inIngredients) {
      // Any other line that is not a list item ends the ingredients.
      inIngredients = false;
    }
    // Servings are read outside the ingredient list, so "makes 2 cups" in a line never counts.
    if (servings === null) {
      const m = SERVINGS.exec(text);
      if (m) servings = Number(m[1] ?? m[2]);
    }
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
  // "T" and "t" are the only case-sensitive ones: tablespoon and teaspoon.
  [/^(?:tbsp|tbs|tbl|tablespoon|tablespoons)$/i, "tbsp"],
  [/^T$/, "tbsp"],
  [/^(?:tsp|teaspoon|teaspoons)$/i, "tsp"],
  [/^t$/, "tsp"],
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

/** The longest name nutrition-facts takes for a component. */
const MAX_NAME = 200;

export function parseLine(line: string): ParsedLine {
  let s = line.replace(/\s+/g, " ").trim();
  const leads = new RegExp(`^${AMOUNT}`).test(s);
  // "olive oil for frying", "4 tortillas, for serving": the use is not the food.
  s = s.replace(/,?\s*\bfor (?:frying|serving|garnish)\b/gi, "").trim();
  // "Salt to taste", "a pinch of pepper": nothing to measure. A line that
  // starts with an amount is measured, whatever else it says.
  if (!leads && /\b(?:to taste|as needed|pinch|dash|splash)\b/i.test(s)) {
    return { quantity: null, unit: "", name: cleanName(s.replace(/\b(?:to taste|as needed)\b/gi, "")), flags: ["to_taste"] };
  }
  const m = new RegExp(`^${AMOUNT}\\s*(.*)$`).exec(s);
  if (!m) {
    const flags = /\b(?:pinch|dash|splash|for frying|for serving)\b/i.test(line) ? ["to_taste"] : ["no_quantity"];
    return { quantity: null, unit: "", name: cleanName(s.replace(/\([^)]*\)/g, " ")), flags };
  }
  let quantity = amount(m[1]);
  let rest = m[2].trim();
  // "1 (14 oz) can tomatoes": the can's weight is the amount.
  const can = /^\((\d+(?:\.\d+)?)\s*(oz|g|ml)\)\s*(?:can|cans|tin|tins|jar|jars|package|packages|pkg)?\s*(.*)$/i.exec(rest);
  if (can && quantity !== null) {
    return finish(quantity * Number(can[1]), can[2].toLowerCase(), can[3]);
  }
  // Any other parenthesis — "2 cups (480 ml) stock", "(optional)" — is not the food.
  rest = rest.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  // "200g pasta" splits as "200" + "g pasta"; "1 lb. beef" keeps its dot out of the name.
  const word = /^([A-Za-z]+)\.?(?=\s|$)\s*(?:of\s+)?(.*)$/.exec(rest);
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
  return finish(quantity, unit, rest);
}

function finish(quantity: number | null, unit: string, rest: string): ParsedLine {
  const name = cleanName(rest).slice(0, MAX_NAME);
  // "1/0 cup" is Infinity: no amount, not an error at nutrition-facts.
  if (quantity === null || !Number.isFinite(quantity) || !(quantity > 0)) return { quantity: null, unit: "", name, flags: ["no_quantity"] };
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
