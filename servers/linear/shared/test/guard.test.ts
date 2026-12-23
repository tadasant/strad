import { describe, expect, it } from "vitest";
import { checkMutation, checkQuery } from "../src/guard.js";

/** The read-only promise of a slug that allows `query_graphql` and not `mutate_graphql`. */
describe("checkQuery", () => {
  const refused: [string, string, string?][] = [
    ["a mutation", "mutation { issueArchive(id: \"1\") { success } }"],
    ["a named mutation", "mutation Go { issueArchive(id: \"1\") { success } }"],
    ["a mutation after a query, with the query selected", "query A { viewer { id } } mutation B { x }", "A"],
    ["a mutation before a query, with the query selected", "mutation B { x } query A { viewer { id } }", "A"],
    ["a mutation after a query, with nothing selected", "query A { viewer { id } } mutation B { x }"],
    ["a mutation after an anonymous query", "{ viewer { id } } mutation B { x }"],
    ["a mutation selected by name beside a query", "query A { viewer { id } } mutation B { x }", "B"],
    ["a subscription", "subscription { issueCreated { id } }"],
    ["a mutation behind a comment and commas", "# query\n,,,mutation,{ x }"],
    ["a mutation behind a byte order mark", "\uFEFFmutation { x }"],
    ["a mutation whose fields are in a fragment", "fragment F on Mutation { x } mutation { ...F }"],
    ["a mutation named query", "mutation query { x }"],
  ];
  it.each(refused)("refuses %s", (_what, source, operationName) => {
    expect(() => checkQuery(source, operationName)).toThrow(/Refused: the document contains a (mutation|subscription)/);
  });

  it("sends a query, printed from what was parsed", () => {
    expect(checkQuery("  # mutation { x }\n{viewer{id}}").document).toBe("{\n  viewer {\n    id\n  }\n}");
    // The word is only a word inside a string or as a field's name.
    expect(checkQuery('query { issues(filter: "mutation { x }") { mutation } }').document).toContain("mutation { x }");
  });

  it("takes several queries only with the one to run named", () => {
    const two = "query A { a } query B { b }";
    expect(() => checkQuery(two)).toThrow(/several operations/);
    expect(() => checkQuery(two, "C")).toThrow(/no operation named "C"/);
    expect(checkQuery(two, "B").operationName).toBe("B");
  });

  it("refuses what is not an operation", () => {
    expect(() => checkQuery("query {")).toThrow(/not valid GraphQL/);
    expect(() => checkQuery("fragment F on Issue { id }")).toThrow(/no operation/);
    expect(() => checkQuery("type A { b: Int } query { a }")).toThrow(/defines schema types/);
    expect(() => checkQuery(`{ ${"a ".repeat(60_000)} }`)).toThrow(/over 100000 characters/);
    expect(() => checkQuery(`{ ${"a ".repeat(30_000)} }`)).toThrow(/not valid GraphQL/);
  });
});

describe("what a document prints to", () => {
  it("is bounded, however small the document that nests or quotes its way there", () => {
    expect(() => checkQuery("{" + "a{".repeat(60) + "b" + "}".repeat(60) + "}")).toThrow(/more than 50 levels/);
    expect(() => checkQuery("{" + "a{".repeat(9_000) + "b" + "}".repeat(9_000) + "}")).toThrow(/levels deep|not valid GraphQL/);
    const lines = "\n".repeat(90_000);
    const { document } = checkQuery(`{ ${"a{".repeat(40)} b(c: """x${lines}y""") ${"}".repeat(40)} }`);
    expect(document.length).toBeLessThan(300_000);
    expect(document).toContain("x\\n");
  });
});

describe("checkMutation", () => {
  it("sends mutations and nothing else", () => {
    expect(checkMutation("mutation { x }").document).toContain("mutation");
    expect(() => checkMutation("{ viewer { id } }")).toThrow(/contains a query/);
    expect(() => checkMutation("mutation A { x } query B { y }", "A")).toThrow(/contains a query/);
    expect(() => checkMutation("subscription { x }")).toThrow(/contains a subscription/);
  });
});
