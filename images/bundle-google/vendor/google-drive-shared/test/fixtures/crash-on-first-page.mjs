/** A stand-in for `src/pdf/render-process.ts` that opens a PDF and dies on the first page asked for. */
process.once("message", () => {
  const selected = Array.from({ length: 10 }, (_, i) => i + 3);
  process.send({ type: "opened", pageCount: 12, selected }, undefined, undefined, () => process.exit(7));
});
