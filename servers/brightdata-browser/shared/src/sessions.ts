/**
 * Browser sessions that outlive a tool call.
 *
 * THE STATE IS THIS PROCESS'S. strad serves every request on a fresh MCP server
 * and forwards a tool's name and arguments, so nothing in the protocol ties two
 * calls together. What does is the `session_id` that `open_session` returns: a
 * live CDP connection to a browser at BrightData is held here, in memory, under
 * that id. A restart drops the connections, and BrightData ends a browser whose
 * client has gone quiet. Nothing is written down.
 *
 * THE ID IS THE ONLY KEY. It is 192 random bits, no tool lists ids, and a wrong
 * one gets one answer whether or not other sessions exist. Core does not say who
 * is calling, so this is what keeps one caller out of another's browser.
 *
 * NOTHING IS LEFT RUNNING. A session closes after five minutes without a call,
 * and after 55 minutes whatever happens. BrightData's own limits, five and
 * sixty, are what end one this process did not live to close.
 */

import { randomBytes } from "node:crypto";

import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

import { BROWSER_ENDPOINT, type ZoneLogin } from "./config.js";
import { TypedNumbers } from "./masking.js";

export const IDLE_MS = 5 * 60_000;
export const MAX_AGE_MS = 55 * 60_000;
export const MAX_SESSIONS = 5;
/** The longest one call may hold a session. Under core's two minutes, with a connect in front. */
export const CALL_MS = 75_000;
const CONNECT_TIMEOUT_MS = 20_000;
const SETUP_TIMEOUT_MS = 5_000;
const CAPTCHA_TIMEOUT_MS = 2_000;
const CLOSE_TIMEOUT_MS = 4_000;
const REMEMBERED_ENDINGS = 100;
const MAX_NOTES = 10;

/** The caller can act on this one. Its message is shown as-is. */
export class SessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionError";
  }
}

export interface Session {
  readonly id: string;
  readonly browser: Browser;
  readonly context: BrowserContext;
  /** The tab being driven: the last of `tabs`, or whatever is left open when they have all closed. */
  page: Page;
  /** The first tab, then each one the site opened from there, without those that have closed. */
  tabs: Page[];
  /** What happened that the agent did not ask for, told on the next result. */
  notes: string[];
  /** How many more there were than `notes` keeps. */
  droppedNotes: number;
  /** Numbers typed in this session, so the page can be stopped from repeating them. In memory only. */
  readonly typed: TypedNumbers;
  queue: Promise<unknown>;
  busy: number;
  idle?: NodeJS.Timeout;
  life?: NodeJS.Timeout;
}

export interface SessionsOptions {
  /** Injected in tests. Production is BrightData's. */
  endpoint?: string;
  idleMs?: number;
  maxAgeMs?: number;
  maxSessions?: number;
  callMs?: number;
}

/** `work`, or a rejection once `ms` have passed. The work itself is not stopped. */
export async function within<T>(ms: number, work: Promise<T>, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  work.catch(() => {});
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new SessionError(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function note(session: Session, text: string): void {
  // A page can raise dialogs in a loop.
  if (session.notes.length < MAX_NOTES) session.notes.push(text);
  else session.droppedNotes++;
}

const OVERDUE = "The page did not answer in time.";

const minutes = (ms: number): number => Math.round(ms / 60_000);

export class Sessions {
  private readonly live = new Map<string, Session>();
  private readonly endings = new Map<string, string>();
  private opening = 0;
  /** Connected, and not yet a session: `closeAll` has to end these too. */
  private readonly starting = new Set<Browser>();
  private closed = false;
  private readonly endpoint: string;
  private readonly idleMs: number;
  private readonly maxAgeMs: number;
  private readonly maxSessions: number;
  private readonly callMs: number;

  constructor(options: SessionsOptions = {}) {
    this.endpoint = options.endpoint ?? BROWSER_ENDPOINT;
    this.idleMs = options.idleMs ?? IDLE_MS;
    this.maxAgeMs = options.maxAgeMs ?? MAX_AGE_MS;
    this.maxSessions = options.maxSessions ?? MAX_SESSIONS;
    this.callMs = options.callMs ?? CALL_MS;
  }

  get size(): number {
    return this.live.size;
  }

  /** `login` is called only once there is room, so a refused open asks BrightData nothing. */
  async open(login: () => Promise<ZoneLogin>, country?: string): Promise<Session> {
    if (this.live.size + this.opening >= this.maxSessions) {
      throw new SessionError(
        `All ${this.maxSessions} browser sessions are in use. Close one you no longer need with close_session, or ` +
          `wait: a session nobody uses closes after ${minutes(this.idleMs)} minutes.`,
      );
    }
    this.opening++;
    let browser: Browser | undefined;
    try {
      const { username, password } = await login();
      const user = country ? `${username}-country-${country}` : username;
      // In a header and not in the URL, because Playwright quotes the URL in its
      // connection errors.
      browser = await chromium.connectOverCDP(this.endpoint, {
        headers: { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}` },
        timeout: CONNECT_TIMEOUT_MS,
      });
      const connected = browser;
      this.starting.add(connected);
      const { context, page } = await within(
        SETUP_TIMEOUT_MS,
        (async () => {
          const context = connected.contexts()[0] ?? (await connected.newContext());
          return { context, page: context.pages()[0] ?? (await context.newPage()) };
        })(),
        "BrightData connected a browser that did not answer. Try again.",
      );

      const session: Session = {
        id: `bs_${randomBytes(24).toString("base64url")}`,
        browser,
        context,
        page,
        tabs: [page],
        notes: [],
        droppedNotes: 0,
        typed: new TypedNumbers(),
        queue: Promise.resolve(),
        busy: 0,
      };
      await solveWithoutSubmitting(context, page);
      if (this.closed) throw new SessionError("strad is restarting. Try again in a minute.");

      this.watch(session, page);
      context.on("page", (opened) => {
        this.watch(session, opened);
        void solveWithoutSubmitting(context, opened);
        // `popup` never comes for a tab whose opener has closed. One with an
        // address is still the site's: a browser's startup tab is blank.
        if (/^https?:/.test(opened.url())) this.follow(session, opened);
      });
      browser.on("disconnected", () => {
        void this.end(session.id, "BrightData ended it, which it does after 5 minutes idle, 60 minutes in all, or a fault");
      });

      this.live.set(session.id, session);
      session.life = setTimeout(() => {
        void this.end(session.id, `it reached the ${minutes(this.maxAgeMs)}-minute limit`);
      }, this.maxAgeMs);
      session.life.unref();
      this.rest(session);
      return session;
    } catch (error) {
      if (browser) await closeBrowser(browser);
      throw error;
    } finally {
      if (browser) this.starting.delete(browser);
      this.opening--;
    }
  }

  /** Runs `work` on the session, after whatever it is already doing. */
  async use<T>(id: string, work: (session: Session) => Promise<T>): Promise<T> {
    const session = this.live.get(id);
    if (!session) throw this.gone(id);
    clearTimeout(session.idle);
    session.busy++;
    const turn = session.queue.then(async () => {
      if (!this.live.has(id)) throw this.gone(id);
      try {
        return await within(this.callMs, work(session), OVERDUE);
      } catch (error) {
        // A page that hangs would hold the session, and its slot, until its age limit.
        if (error instanceof SessionError && error.message === OVERDUE) await this.end(id, "the page stopped answering");
        throw error;
      }
    });
    session.queue = turn.catch(() => {});
    try {
      return await turn;
    } catch (error) {
      // The browser went away under the call: say that, not Playwright's words.
      if (!this.live.has(id)) throw this.gone(id);
      throw error;
    } finally {
      session.busy--;
      if (this.live.has(id) && session.busy === 0) this.rest(session);
    }
  }

  /** False when there was nothing to close, which is not an error. */
  async close(id: string): Promise<boolean> {
    return this.end(id, "it was closed with close_session");
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    await Promise.all([
      ...[...this.live.keys()].map((id) => this.end(id, "strad restarted")),
      ...[...this.starting].map(closeBrowser),
    ]);
  }

  private gone(id: string): SessionError {
    const why = this.endings.get(id);
    return new SessionError(
      why
        ? `This browser session is over: ${why}. Open a new one with open_session. Whatever the page held, a cart or a half-filled form, is gone.`
        : "No such browser session: it ended, strad restarted, or the id is wrong. Open a new one with open_session.",
    );
  }

  private rest(session: Session): void {
    clearTimeout(session.idle);
    session.idle = setTimeout(() => {
      void this.end(session.id, `nobody used it for ${minutes(this.idleMs)} minutes`);
    }, this.idleMs);
    session.idle.unref();
  }

  private async end(id: string, why: string): Promise<boolean> {
    const session = this.live.get(id);
    if (!session) return false;
    // First, so the `disconnected` event our own close causes finds nothing.
    this.live.delete(id);
    clearTimeout(session.idle);
    clearTimeout(session.life);
    this.endings.set(id, why);
    if (this.endings.size > REMEMBERED_ENDINGS) this.endings.delete(this.endings.keys().next().value!);
    await closeBrowser(session.browser);
    return true;
  }

  /** Moves the session to a tab the site opened, once. */
  private follow(session: Session, opened: Page): void {
    if (opened.isClosed() || session.tabs.includes(opened)) return;
    session.tabs.push(opened);
    session.page = opened;
    note(session, "The site opened a new tab, and this session is on it now.");
  }

  private watch(session: Session, page: Page): void {
    page.on("dialog", (dialog) => {
      // "Leave this page?", asked because the agent is leaving it.
      if (dialog.type() === "beforeunload") {
        void dialog.accept().catch(() => {});
        return;
      }
      // Dismissed, so "Place this order?" is never answered yes by nobody.
      note(session, `The page showed a ${dialog.type()} dialog, and it was dismissed: ${dialog.message().slice(0, 2_000)}`);
      void dialog.dismiss().catch(() => {});
    });
    // Not every tab that turns up: a browser's own startup tab can arrive after
    // the connection, blank, and the site did not open that one.
    page.on("popup", (opened) => this.follow(session, opened));
    page.on("close", () => {
      session.tabs = session.tabs.filter((tab) => tab !== page);
      if (session.page !== page) return;
      const before = session.tabs.at(-1);
      const next = before ?? session.context.pages().filter((p) => !p.isClosed()).at(-1);
      if (!next) return;
      session.page = next;
      note(session, `That tab closed, and this session is ${before ? "back on the one before it" : "on another that was open"}.`);
    });
  }
}

/**
 * BrightData solves a CAPTCHA by itself and then SUBMITS THE FORM it sits in,
 * which on a checkout is an order nobody placed. This asks it to solve only.
 * Best-effort: the method is BrightData's own, and a browser without it (the one
 * the tests drive) says so and carries on.
 */
async function solveWithoutSubmitting(context: BrowserContext, page: Page): Promise<void> {
  const ask = async () => {
    // Left attached: the setting may last only as long as the connection that made it.
    const cdp = await context.newCDPSession(page);
    const send = cdp.send.bind(cdp) as unknown as (method: string, params: unknown) => Promise<unknown>;
    await send("Captcha.setAutoSolve", {
      autoSolve: true,
      options: [
        { type: "usercaptcha", submit_form: false },
        { type: "hcaptcha", submit_form: false },
      ],
    });
  };
  // The docs tell the reader it may still happen.
  await within(CAPTCHA_TIMEOUT_MS, ask(), "").catch(() => {});
}

async function closeBrowser(browser: Browser): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    browser.close().catch(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
}
