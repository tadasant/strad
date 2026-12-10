/**
 * What one PDF read may cost, in one place. A PDF is untrusted input, and in a
 * strad bundle this process also serves every other mount, so each of these is
 * a ceiling on what one call can take from the rest.
 *
 * The three clocks add up to under two minutes, strad core's upstream timeout,
 * so a slow file ends in this server's message rather than in a dropped call.
 */
export interface PdfLimits {
  /** The largest PDF downloaded, in bytes. */
  maxBytes: number;
  /** Pages returned when the caller names none. */
  defaultPages: number;
  /** Pages returned in one call, at most. */
  maxPagesPerCall: number;
  /** A page image is at most this wide… */
  maxImageWidth: number;
  /** …and at most this many pixels in all, whatever shape the page is. */
  maxImagePixels: number;
  /** Past this many bytes of page images, the call stops after the current page. */
  maxImageBytes: number;
  /** How long a call may wait for the one before it. */
  queueTimeoutMs: number;
  /** Wall clock for the download. */
  downloadTimeoutMs: number;
  /** Wall clock for reading the pages. What is done by then is returned. */
  readTimeoutMs: number;
  /** Calls allowed to wait, per process. */
  maxQueued: number;
}

export const PDF_LIMITS: PdfLimits = {
  maxBytes: 40 * 1024 * 1024,
  defaultPages: 5,
  maxPagesPerCall: 10,
  maxImageWidth: 1400,
  maxImagePixels: 4_000_000,
  maxImageBytes: 8 * 1024 * 1024,
  queueTimeoutMs: 20_000,
  downloadTimeoutMs: 40_000,
  readTimeoutMs: 45_000,
  maxQueued: 4,
};
