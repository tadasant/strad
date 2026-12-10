/**
 * The child process `runner.ts` forks: one job in, the reader's events out,
 * then exit. Everything is imported inside the `try`, so a module that does not
 * load is an answer and not a silent exit.
 */
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type { PdfEvent, PdfJob } from './render.js';

export type ChildMessage = PdfEvent | { type: 'error'; message: string };

const send = (message: ChildMessage) =>
  new Promise<void>((resolve) => process.send?.(message, undefined, undefined, () => resolve()));

/** How this process ends when it is over its memory limit. The parent reads it as that. */
export const OUT_OF_MEMORY_SIGNAL = 'SIGUSR2';

/**
 * A thread that watches this process, because its main thread can be busy in
 * one page for as long as a hostile file likes. It ends the process when its
 * memory passes the limit, and when the parent is gone and nobody is left to
 * enforce the deadline.
 */
const WATCHDOG = `
const { workerData } = require('node:worker_threads');
const parent = process.ppid;
setInterval(() => {
  if (process.memoryUsage.rss() > workerData.maxBytes) process.kill(process.pid, workerData.signal);
  if (process.ppid !== parent) process.kill(process.pid, 'SIGKILL');
}, 25);
`;

async function guard(maxMemoryMb: number): Promise<void> {
  try {
    // If the container runs out first, the kernel should pick this process and
    // not the server that started it.
    writeFileSync('/proc/self/oom_score_adj', '1000');
  } catch {
    // Not Linux, or not allowed: the watchdog is the limit.
  }
  const watchdog = new Worker(WATCHDOG, {
    eval: true,
    workerData: { maxBytes: maxMemoryMb * 1024 * 1024, signal: OUT_OF_MEMORY_SIGNAL },
  });
  await once(watchdog, 'online');
  watchdog.unref();
}

// The parent is gone: nobody is waiting for the rest.
process.on('disconnect', () => process.exit(0));

process.once('message', async ({ job, maxMemoryMb }: { job: PdfJob; maxMemoryMb: number }) => {
  try {
    await guard(maxMemoryMb);
    const { readPdf } = await import('./render.js');
    await readPdf(job, (event) => void send(event));
  } catch (err) {
    await send({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
});
