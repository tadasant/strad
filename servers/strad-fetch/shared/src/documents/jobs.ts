/**
 * The CPU work, off the event loop.
 *
 * Decoding a scanned page is a plain JavaScript loop over ~12 million pixels:
 * about a second a page. In the bundle this process is also every other
 * mount's server and the health check App Platform polls, so the work runs in a
 * WORKER THREAD, one per job, and a job past its deadline is TERMINATED rather
 * than merely abandoned while it keeps the CPU. The runner is image-tools'
 * (servers/image-tools/shared/src/jobs.ts), specialised to one job kind.
 *
 * Jobs are admitted one at a time per process (`maxConcurrentJobs`): a decoded
 * page is ~50 MB of RGBA, and the container is shared with a Chromium.
 */
import { Worker } from "node:worker_threads";

import type { Limits } from "./limits.js";
import { renderPdf, type RenderJob, type RenderResult } from "./render.js";

export type Job = RenderJob;
export type JobOutput = RenderResult;

/** Thrown when a job cannot start or finish, or fails. The message is for the caller. */
export class JobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobError";
  }
}

/** The job itself. Runs inside the worker; exported so tests can run it inline. */
export function executeJob(job: Job): Promise<JobOutput> {
  return renderPdf(job);
}

/** Run one job. `signal` is the caller's cancellation: it leaves the queue or stops the worker. */
export type RunJob = (job: Job, signal?: AbortSignal) => Promise<JobOutput>;

/**
 * A counting semaphore with a BOUNDED queue. A caller queues holding its
 * already-downloaded document, so an unbounded queue is N callers × a document in
 * this process — the very peak the gate exists to prevent. Past `maxQueued`
 * the caller is refused at once; in the queue, it gives up after `timeoutMs`
 * or when its own call is cancelled.
 */
class Gate {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    private readonly size: number,
    private readonly maxQueued: number,
  ) {}

  async acquire(timeoutMs: number, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new JobError("The call was cancelled.");
    if (this.active < this.size) {
      this.active++;
      return this.releaser();
    }
    if (this.waiting.length >= this.maxQueued) {
      throw new JobError(
        `Busy: a document job is running and ${this.waiting.length} more are waiting. Retry shortly.`,
      );
    }
    return new Promise((resolve, reject) => {
      const leave = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const at = this.waiting.indexOf(grant);
        if (at >= 0) this.waiting.splice(at, 1);
      };
      const grant = () => {
        leave();
        this.active++;
        resolve(this.releaser());
      };
      const onAbort = () => {
        leave();
        reject(new JobError("The call was cancelled."));
      };
      const timer = setTimeout(() => {
        leave();
        reject(
          new JobError(
            `Busy: another document job has held the worker for ${Math.round(timeoutMs / 1000)}s. Retry shortly.`,
          ),
        );
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(grant);
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.waiting[0]?.();
    };
  }
}

export interface WorkerRunnerOptions {
  limits: Pick<
    Limits,
    "jobTimeoutMs" | "queueTimeoutMs" | "maxConcurrentJobs" | "maxQueuedJobs"
  >;
  /** The built worker entry. Defaults to `worker.js` beside this module. */
  workerUrl?: URL;
}

/**
 * Run each job in a fresh worker. ONE runner per process is the point — it is
 * the gate — so every factory shares the default one.
 */
export function createWorkerRunner(options: WorkerRunnerOptions): RunJob {
  const { limits } = options;
  const workerUrl =
    options.workerUrl ?? new URL("./worker.js", import.meta.url);
  const gate = new Gate(limits.maxConcurrentJobs, limits.maxQueuedJobs);

  return async (job, signal) => {
    const release = await gate.acquire(limits.queueTimeoutMs, signal);
    try {
      return await runInWorker(workerUrl, job, limits.jobTimeoutMs, signal);
    } finally {
      release();
    }
  };
}

type WorkerReply =
  { ok: true; output: JobOutput } | { ok: false; message: string };

/**
 * Settles only once the worker has EXITED, so the gate is released after the
 * worker's memory is gone rather than while a terminated one is still tearing
 * down beside the next job.
 */
function runInWorker(
  workerUrl: URL,
  job: Job,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<JobOutput> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, {
      // The JS heap only: pixel buffers are off-heap, one decoded page at a time.
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      void worker.terminate().finally(fn);
    };
    const onAbort = () =>
      finish(() => reject(new JobError("The call was cancelled.")));
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(
            new JobError(
              `The document job took longer than ${Math.round(timeoutMs / 1000)}s and was stopped. ` +
                "Ask for fewer pages.",
            ),
          ),
        ),
      timeoutMs,
    );
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (reply: WorkerReply) =>
      finish(() =>
        reply.ok ? resolve(reply.output) : reject(new JobError(reply.message)),
      ),
    );
    worker.once("error", (err) =>
      finish(() =>
        reject(new JobError(`The document job failed: ${err.message}`)),
      ),
    );
    worker.once("exit", (code) =>
      finish(() =>
        reject(
          new JobError(
            `The document job's worker exited (code ${code}) without an answer.`,
          ),
        ),
      ),
    );
    // COPIED, not transferred. A small Buffer is a view on Node's shared pool,
    // and transferring its ArrayBuffer would detach every other view on it.
    worker.postMessage(job);
  });
}
