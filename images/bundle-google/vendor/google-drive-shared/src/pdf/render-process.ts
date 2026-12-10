/**
 * The child process `runner.ts` forks: one job in, the reader's events out,
 * then exit. Everything is imported inside the `try`, so a module that does not
 * load is an answer and not a silent exit.
 */
import type { PdfEvent, PdfJob } from './render.js';

export type ChildMessage = PdfEvent | { type: 'error'; message: string };

const send = (message: ChildMessage) =>
  new Promise<void>((resolve) => process.send?.(message, undefined, undefined, () => resolve()));

// The parent is gone: nobody is waiting for the rest.
process.on('disconnect', () => process.exit(0));

process.once('message', async (job: PdfJob) => {
  try {
    const { readPdf } = await import('./render.js');
    await readPdf(job, (event) => void send(event));
  } catch (err) {
    await send({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
});
