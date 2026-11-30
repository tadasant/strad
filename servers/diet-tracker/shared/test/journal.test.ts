/**
 * The Cooking Journal parser (src/journal.ts) over a REPRESENTATIVE
 * notion-fetch result — Notion's documented shape with invented recipes —
 * and the ingredient-line parser.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { contentHash, fetchText, parseJournal, parseLine, recipeName } from "../src/index.js";

const FIXTURE = readFileSync(new URL("./fixtures/cooking-journal.notion-fetch.json", import.meta.url), "utf8");

describe("parseJournal", () => {
  const parsed = parseJournal(FIXTURE);

  it("reads every top-level toggle and toggle heading with an ingredient list, in page order", () => {
    expect(parsed.recipes.map((r) => r.name)).toEqual(["Farro Carbonara", "Chicken Tikka Masala", "Lemon Lentil Soup"]);
    expect(parsed.skipped).toEqual(["Ideas to try", "Pantry"]);
  });

  it("takes the list after 'Ingredients' — bold, bare or a heading — up to the next non-list line, sub-lists included", () => {
    const [carbonara, tikka, soup] = parsed.recipes;
    expect(carbonara.lines).toEqual(["300 g farro", "150g pancetta, diced", "3 large eggs", "1/2 cup grated parmesan", "Black pepper to taste"]);
    expect(tikka.lines).toContain("1 1/2 tbsp garam masala");
    expect(tikka.lines).not.toContain("For the sauce:");
    expect(tikka.lines).not.toContain("Notes: double the sauce next time.");
    expect(soup.lines).toHaveLength(4);
  });

  it("reads servings from 'Recipe for N' and 'Serves N', and leaves them unknown otherwise", () => {
    expect(parsed.recipes.map((r) => r.servings)).toEqual([4, 6, null]);
  });

  it("gives a recipe an id from its name, and a content hash from its ingredient lines only", () => {
    const again = parseJournal(FIXTURE.replace("Cook the farro.", "Cook the farro well."));
    expect(again.recipes[0].id).toBe(parsed.recipes[0].id);
    expect(again.recipes[0].content_hash).toBe(parsed.recipes[0].content_hash);
    const changed = parseJournal(FIXTURE.replace("300 g farro", "350 g farro"));
    expect(changed.recipes[0].content_hash).not.toBe(parsed.recipes[0].content_hash);
    expect(changed.recipes[1].content_hash).toBe(parsed.recipes[1].content_hash);
    // Whitespace and case do not count as a change.
    expect(contentHash(["300 g  Farro"])).toBe(contentHash(["300 g farro"]));
  });

  it("strips dates and people from a title", () => {
    expect(recipeName("2026-10-12 Farro Carbonara")).toBe("Farro Carbonara");
    expect(recipeName("Nov 2 — Sam & me: Chicken Tikka Masala")).toBe("Chicken Tikka Masala");
    expect(recipeName("11/20/26 Lemon Lentil Soup")).toBe("Lemon Lentil Soup");
    expect(recipeName("w/ Alex - Shakshuka")).toBe("Shakshuka");
    expect(recipeName("**Pad Thai** {color=\"blue\"}")).toBe("Pad Thai");
    // A colon inside a name with no people before it stays.
    expect(recipeName("Soup: the green one")).toBe("Soup: the green one");
  });

  it("accepts the page text bare, not only wrapped in JSON", () => {
    expect(parseJournal(fetchText(FIXTURE)).recipes).toHaveLength(3);
  });
});

describe("parseLine", () => {
  it.each([
    ["300 g farro", 300, "g", "farro"],
    ["150g pancetta, diced", 150, "g", "pancetta"],
    ["3 large eggs", 3, "large", "eggs"],
    ["1/2 cup grated parmesan", 0.5, "cup", "grated parmesan"],
    ["1 1/2 tbsp garam masala", 1.5, "tbsp", "garam masala"],
    ["½ cup heavy cream", 0.5, "cup", "heavy cream"],
    ["1 (14 oz) can crushed tomatoes", 14, "oz", "crushed tomatoes"],
    ["2 lb chicken thighs", 2, "lb", "chicken thighs"],
    ["1 kg potatoes", 1000, "g", "potatoes"],
    ["2-3 carrots", 2.5, "serving", "carrots"],
    ["3 cloves garlic, minced", 3, "clove", "garlic"],
    ["2 cups of flour", 2, "cup", "flour"],
  ])("%s", (line, quantity, unit, name) => {
    expect(parseLine(line)).toEqual({ quantity, unit, name, flags: [] });
  });

  it("flags a line it cannot measure, and one that is to taste", () => {
    expect(parseLine("A handful of cilantro").flags).toEqual(["no_quantity"]);
    expect(parseLine("Black pepper to taste")).toMatchObject({ quantity: null, name: "Black pepper", flags: ["to_taste"] });
    expect(parseLine("a pinch of salt").flags).toEqual(["to_taste"]);
  });
});
