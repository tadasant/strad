/**
 * Runs a PDF read in a CHILD PROCESS, one at a time.
 *
 * PDF.js and the canvas are CPU work over a file a stranger may have made, in a
 * process that also serves every other mount and the health check. A child
 * keeps the event loop free, can be killed at its deadline whatever it is
 * doing, and takes its memory with it. It is a process and not a worker thread
 * because the canvas is native code: a crash in it would take a thread's whole
 * process down. The child watches its own memory (`render-process.ts`).
 *
 * Its environment is EMPTY, so no credential is handed to it. That is not a
 * sandbox: it runs as the same user, and code that took the child over could
 * read what that user can.
 */
import { fork } from 'node:child_process';
import { PDF_LIMITS } from './limits.js';
import { formatPages } from './pages.js';
import type { PdfJob, PdfPage } from './render.js';
import type { ChildMessage, OUT_OF_MEMORY_SIGNAL } from './render-process.js';

/** Typed against the child's, whose module only runs in the child. */
const OUT_OF_MEMORY: typeof OUT_OF_MEMORY_SIGNAL = 'SIGUSR2';

export interface PdfReadResult {
  pageCount: number;
  /** Every page the caller asked for, returned or not. */
  selected: number[];
  pages: PdfPage[];
  /** Why the read ended early, when it did: `pages` is what was finished by then. */
  stopped: string | null;
}

export type RunPdf = (job: PdfJob, signal?: AbortSignal) => Promise<PdfReadResult>;

/**
 * Admission, one at a time with a short bounded queue. It is taken BEFORE the
 * download, so callers that wait are not each holding a PDF in memory.
 */
export class Gate {
  private busy = false;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly maxQueued: number) {}

  async acquire(timeoutMs: number, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.busy) {
      if (this.waiting.length >= this.maxQueued) {
        throw new Error(`Busy: a PDF is being read and ${this.waiting.length} more are waiting. Retry shortly.`);
      }
      await new Promise<void>((resolve, reject) => {
        const settle = (then: () => void) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          const at = this.waiting.indexOf(grant);
          if (at >= 0) this.waiting.splice(at, 1);
          then();
        };
        const grant = () => settle(resolve);
        const onAbort = () => settle(() => reject(new Error('The call was cancelled.')));
        const timer = setTimeout(
          () => settle(() => reject(new Error(`Busy: waited ${timeoutMs / 1000}s for another PDF to be read. Retry shortly.`))),
          timeoutMs
        );
        signal?.addEventListener('abort', onAbort, { once: true });
        this.waiting.push(grant);
      });
    }
    this.busy = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Handed straight to the next caller: `busy` stays true, so a call that
      // arrives before that caller resumes cannot slip in beside it.
      const next = this.waiting[0];
      if (next) next();
      else this.busy = false;
    };
  }
}

export interface ProcessRunnerOptions {
  timeoutMs?: number;
  maxMemoryMb?: number;
  /** The built child entry. Defaults to the one beside this module. */
  entry?: URL;
}

export function createProcessRunner(options: ProcessRunnerOptions = {}): RunPdf {
  const timeoutMs = options.timeoutMs ?? PDF_LIMITS.readTimeoutMs;
  const maxMemoryMb = options.maxMemoryMb ?? PDF_LIMITS.maxMemoryMb;
  const entry = options.entry ?? new URL('./render-process.js', import.meta.url);

  return (job, signal) =>
    new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const child = fork(entry, {
        env: {},
        // Not the parent's: a bundle starts with `--import` hooks of its own.
        execArgv: ['--max-old-space-size=512'],
        // stdout carries only protocol messages in stdio mode.
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'advanced',
      });
      const result: PdfReadResult = { pageCount: 0, selected: [], pages: [], stopped: null };

      // Settles once the child has EXITED, so the next read starts with its memory back.
      let outcome: (() => void) | undefined;
      const finish = (settle: () => void) => {
        if (outcome) return;
        outcome = settle;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) settle();
        else {
          child.once('exit', settle);
          child.kill('SIGKILL');
        }
      };
      const fail = (message: string) => finish(() => reject(new Error(message)));
      const onAbort = () => fail('The call was cancelled.');
      /**
       * Keep the pages that were finished. With none, it is an error that names
       * the page it stopped on and the call that goes round it, because asking
       * again for the same pages would stop in the same place.
       */
      const stop = (why: string, advice = '') => {
        if (outcome) return;
        const at = result.selected[result.pages.length];
        if (at === undefined && result.pages.length === 0) return fail(`This PDF cannot be opened here: ${why}.`);
        if (result.pages.length > 0) {
          result.stopped = at === undefined ? why : `${why} on page ${at}`;
          return finish(() => resolve(result));
        }
        const others = result.selected.slice(1);
        fail(
          `Page ${at} cannot be read here: ${why}.${advice}` +
            (others.length > 0 ? ` To go on without it: pages="${formatPages(others)}".` : '')
        );
      };
      const timer = setTimeout(
        () =>
          stop(
            `the read was stopped at its ${timeoutMs / 1000}s limit`,
            job.images === 'never' ? '' : ' images="never" skips drawing it and returns its text alone.'
          ),
        timeoutMs
      );
      signal?.addEventListener('abort', onAbort, { once: true });

      child.on('message', (message: ChildMessage) => {
        if (message.type === 'opened') {
          result.pageCount = message.pageCount;
          result.selected = message.selected;
        } else if (message.type === 'page') result.pages.push(message.page);
        else if (message.type === 'error') fail(message.message);
        else finish(() => resolve(result));
      });
      child.once('error', (err) => fail(`The PDF reader did not start: ${err.message}`));
      child.once('exit', (code, sig) =>
        stop(
          sig === OUT_OF_MEMORY
            ? `it needs more than the ${maxMemoryMb} MB of memory a PDF may use`
            : `the PDF reader stopped (${sig ?? `code ${code}`})`
        )
      );
      child.send({ job, maxMemoryMb }, (err) => {
        if (err) fail(`The PDF reader did not take the file: ${err.message}`);
      });
    });
}
