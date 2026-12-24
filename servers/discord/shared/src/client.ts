/**
 * The HTTP layer over Discord's REST API, and the only file that makes a request.
 *
 * ONLY `GET`, IN THREE PLACES. The client has one method, `get`. Everything it
 * sends goes through {@link readOnlyFetch}, which refuses any other method and
 * any body. And a path must match {@link READ_ROUTES}, the reads the tools need,
 * so a `GET` on a DM list or a webhook (whose answer holds a token) is refused
 * as well.
 *
 * WAITS ARE BOUNDED PER TOOL CALL. Discord answers 429 when a limit is hit and
 * 202 while a search index is being built, each with a time to wait. One client
 * is made per tool call and may spend {@link WAIT_BUDGET_MS} on it in total, the
 * refused requests' own time included, over at most {@link MAX_WAITS} waits. Past
 * that the call fails and says how long Discord asked for. The count matters as
 * much as the time: Discord bans an address that collects too many 429s.
 *
 * THE TOKEN goes to `https://discord.com` and nowhere else: the origin is a
 * constant and a redirect is refused. What comes back is scrubbed of it before
 * anything reads, quotes or shortens it.
 *
 * @see https://docs.discord.com/developers/reference
 * @see https://docs.discord.com/developers/topics/rate-limits
 */
import { DiscordApiError } from "./errors.js";

export const API_BASE = "https://discord.com/api/v10";
export const REQUEST_TIMEOUT_MS = 20_000;
/** Below the two minutes core gives a call, with room for the requests themselves. */
export const WAIT_BUDGET_MS = 20_000;
export const MAX_WAITS = 6;
/** What to wait when Discord says "try again" and gives no time, or gives 0. */
const SHORT_WAIT_MS = 1_000;

const ID = "[0-9]{15,20}";

/** Every request this server can make. A tool that needs another adds it here. */
export const READ_ROUTES: readonly RegExp[] = [
  /^\/users\/@me$/,
  /^\/users\/@me\/guilds$/,
  new RegExp(`^/guilds/${ID}/channels$`),
  new RegExp(`^/guilds/${ID}/roles$`),
  new RegExp(`^/guilds/${ID}/members/${ID}$`),
  new RegExp(`^/guilds/${ID}/threads/active$`),
  new RegExp(`^/guilds/${ID}/messages/search$`),
  new RegExp(`^/channels/${ID}$`),
  new RegExp(`^/channels/${ID}/messages$`),
  new RegExp(`^/channels/${ID}/messages/${ID}$`),
  new RegExp(`^/channels/${ID}/threads/archived/public$`),
];

export type QueryValue = string | number | boolean | readonly string[] | undefined;

export interface DiscordClient {
  get<T>(path: string, query?: Record<string, QueryValue>): Promise<T>;
}

/** Remove the token from text. Applied to every result and every error. */
export function scrubber(token: string): (text: string) => string {
  return (text) => text.split(token).join("[redacted]");
}

/** A `fetch` that can only read. */
export function readOnlyFetch(impl: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (method !== "GET" || (init?.body !== undefined && init.body !== null)) {
      throw new Error("This server only reads Discord: a request that is not a plain GET was refused.");
    }
    return impl(input, { ...init, method: "GET" });
  }) as typeof fetch;
}

export interface ClientOptions {
  token: string;
  version: string;
  /** From here down, injected by tests. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  waitBudgetMs?: number;
}

interface ErrorBody {
  message?: unknown;
  code?: unknown;
  retry_after?: unknown;
  documents_indexed?: unknown;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function seconds(value: unknown): number | undefined {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
}

function waitMs(header: string | null, body: ErrorBody): number {
  // Whichever is longer: the header is whole seconds and the body a fraction.
  const asked = Math.max(seconds(header ?? undefined) ?? 0, seconds(body.retry_after) ?? 0);
  return asked > 0 ? Math.ceil(asked * 1000) : SHORT_WAIT_MS;
}

function advice(status: number, code: number | undefined): string {
  if (status === 401) {
    return (
      " Discord rejected the bot token: it is wrong or was reset. A human copies a new one from the " +
      "Developer Portal into this deployment's secrets. Retrying will not help."
    );
  }
  if (status === 403) {
    return (
      " The bot may not read this. It needs View Channels and Read Message History there, and Connect as " +
      "well for the chat of a voice or stage channel; a channel's own permissions can take any of them away."
    );
  }
  if (status === 404) {
    if (code === 10004) return " No such server, or the bot is not in it.";
    if (code === 10008) return " No such message in that channel: it may have been deleted.";
    return " Nothing with that id exists, or the bot cannot see it.";
  }
  if (status >= 500) return " Discord is failing on its side. A read is safe to retry shortly.";
  return "";
}

export function createClient(options: ClientOptions): DiscordClient {
  const doFetch = readOnlyFetch(options.fetchImpl ?? fetch);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const scrub = scrubber(options.token);
  let budget = options.waitBudgetMs ?? WAIT_BUDGET_MS;
  let waits = 0;

  async function send(path: string, url: URL): Promise<{ response: Response; text: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await doFetch(url.toString(), {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
        headers: {
          Authorization: `Bot ${options.token}`,
          Accept: "application/json",
          // Discord may block a client that does not name itself this way.
          "User-Agent": `DiscordBot (https://github.com/tadasant/strad, ${options.version})`,
        },
      });
      return { response, text: scrub(await response.text()) };
    } catch (err) {
      if (controller.signal.aborted) {
        throw new DiscordApiError(`Discord (GET ${path}) did not answer within ${timeoutMs} ms.`, 0);
      }
      const inner = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
      const why =
        (err instanceof Error ? err.message : String(err)) + (inner instanceof Error ? ` (${inner.message})` : "");
      throw new DiscordApiError(scrub(`Discord (GET ${path}) could not be reached: ${why}.`), 0);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async get<T>(path: string, query: Record<string, QueryValue> = {}): Promise<T> {
      if (!READ_ROUTES.some((route) => route.test(path))) {
        throw new Error("This server does not make that request to Discord.");
      }
      const url = new URL(API_BASE + path);
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) for (const item of value) url.searchParams.append(key, item);
        else url.searchParams.set(key, String(value));
      }

      for (;;) {
        const started = Date.now();
        const { response, text } = await send(path, url);
        const { status } = response;
        const parsed = parse(text);
        const body: ErrorBody = typeof parsed === "object" && parsed !== null ? (parsed as ErrorBody) : {};

        if (status === 202 || status === 429) {
          const wait = waitMs(response.headers.get("retry-after"), body);
          budget -= Date.now() - started;
          if (wait <= budget && waits < MAX_WAITS) {
            budget -= wait;
            waits += 1;
            await sleep(wait);
            continue;
          }
          const later = `Try again in about ${Math.ceil(wait / 1000)} seconds.`;
          throw new DiscordApiError(
            status === 429
              ? `Discord is rate limiting this bot. ${later}`
              : "Discord is still building this server's search index, so nothing was searched. This is not " +
                `"no results". ${later} get_messages reads a channel without the index.`,
            status,
          );
        }
        if (status === 200) {
          if (parsed === undefined) {
            throw new DiscordApiError(`Discord (GET ${path}) answered 200 with a body that is not JSON.`, status);
          }
          return parsed as T;
        }
        const code = typeof body.code === "number" ? body.code : undefined;
        const said = typeof body.message === "string" ? `: ${body.message.slice(0, 300)}` : "";
        throw new DiscordApiError(
          `Discord (GET ${path}) answered HTTP ${status}${code === undefined ? "" : ` (code ${code})`}${said}.` +
            advice(status, code),
          status,
          code,
        );
      }
    },
  };
}
