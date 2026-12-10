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
  /**
   * The most pages a PDF may claim to have. The count is the file's own word, and
   * a few hundred bytes can claim tens of millions.
   */
  maxPages: number;
  /** A page picture is at most this wide… */
  maxImageWidth: number;
  /**
   * …and this tall. Claude's API refuses an image over 2,000 pixels a side once a
   * conversation holds more than 20, so a taller one would break later turns.
   */
  maxImageHeight: number;
  /** Past this many bytes of page images, the call stops after the current page. */
  maxImageBytes: number;
  /** How long a call may wait for the one before it. */
  queueTimeoutMs: number;
  /** Wall clock for the download. */
  downloadTimeoutMs: number;
  /** Wall clock for reading the pages. What is done by then is returned. */
  readTimeoutMs: number;
  /**
   * The reading process is killed past this much memory, all of it counted: a
   * JavaScript heap limit does not cover decoded images. A 600 dpi colour scan
   * peaks at 575 MB.
   */
  maxMemoryMb: number;
  /** Calls allowed to wait, per process. */
  maxQueued: number;
}

export const PDF_LIMITS: PdfLimits = {
  maxBytes: 40 * 1024 * 1024,
  defaultPages: 5,
  maxPagesPerCall: 10,
  maxPages: 10_000,
  maxImageWidth: 1400,
  maxImageHeight: 2000,
  maxImageBytes: 8 * 1024 * 1024,
  queueTimeoutMs: 20_000,
  downloadTimeoutMs: 40_000,
  readTimeoutMs: 45_000,
  maxMemoryMb: 800,
  maxQueued: 4,
};
