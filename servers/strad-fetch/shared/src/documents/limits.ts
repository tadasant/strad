/**
 * Every bound this server holds itself to, in one place.
 *
 * The bundle shares one process and one container with every other mount and a
 * Chromium, so each of these is a ceiling on what one call may cost the rest.
 */
export interface Limits {
  /** The largest file read, in bytes. A recorded deed is ~1 MB. */
  maxBytes: number;
  /** Wall clock for the download, headers to last byte. */
  fetchTimeoutMs: number;
  /** Pages rendered when the caller names none. */
  defaultPages: number;
  /** Pages rendered in one call, at most. Each is an image in the result. */
  maxPagesPerCall: number;
  /** A rendered page is downscaled to at most this many pixels wide. */
  maxImageWidth: number;
  /** Characters of text-layer text returned in one call, across all pages. */
  maxTextChars: number;
  /** An image document (PNG, JPEG) is returned as it is only up to this size. */
  maxImageBytes: number;
  /** Wall clock for one job in its worker. */
  jobTimeoutMs: number;
  /** How long a call may wait for the worker before it is refused as busy. */
  queueTimeoutMs: number;
  /** Jobs running at once, per process. */
  maxConcurrentJobs: number;
  /** Calls allowed to wait, holding their downloaded bytes, per process. */
  maxQueuedJobs: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxBytes: 40 * 1024 * 1024,
  fetchTimeoutMs: 60_000,
  defaultPages: 5,
  maxPagesPerCall: 10,
  maxImageWidth: 1400,
  maxTextChars: 120_000,
  maxImageBytes: 5 * 1024 * 1024,
  jobTimeoutMs: 120_000,
  queueTimeoutMs: 60_000,
  maxConcurrentJobs: 1,
  maxQueuedJobs: 4,
};
