/**
 * `src/index.ts` boots the whole bundle on import, so its Express wiring is read
 * from the source: the error stripper is the last thing mounted, and a failed
 * bind throws rather than logging that it is serving.
 */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

it("mounts stripError last, then listens, and throws a failed bind", () => {
  const strip = source.indexOf("app.use(stripError());");
  const listen = source.indexOf("app.listen(");
  expect(strip).toBeGreaterThan(-1);
  expect(listen).toBeGreaterThan(strip);
  expect(source.slice(strip + 1, listen)).not.toMatch(/app\.(use|all|get|post|delete)\(/);
  expect(source.slice(listen, listen + 400)).toContain("if (err) throw err;");
});
