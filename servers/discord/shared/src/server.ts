/**
 * The mount: six reads as one bot, inside one slug's allowlists.
 *
 * THE ENVIRONMENT IS READ ON EVERY CALL, through a function the bundle host
 * gives, so a token entered in strad's console and re-read by `paramsRefresh:`
 * works on the next call. `tools/list` reads nothing.
 *
 * NOTHING HERE LOGS. What goes wrong goes to the caller, scrubbed of the token.
 */
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { createClient, scrubber } from "./client.js";
import { loadConfig, type Env } from "./config.js";
import { ConfigError, DiscordApiError, InputError, RefusedError } from "./errors.js";
import { Fence } from "./fence.js";
import type { Args } from "./input.js";
import { TOOLS } from "./tools.js";

/** Above the tools' own list budget: only one enormous message can reach it. */
export const MAX_RESULT_CHARS = 60_000;

export interface CreateMCPServerOptions {
  version: string;
  /** One slug's view of the container's environment, taken afresh per call. */
  env: () => Env;
  /** Tests only, from here down. */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
}

/** A `Server` from the tree's own SDK copy, as much of it as this file uses. */
interface ServerLike {
  setRequestHandler: (schema: unknown, handler: (request: never) => unknown) => void;
}

/** Scrub, then cut: a cut first could split the token past matching. */
function render(value: unknown, scrub: (text: string) => string): string {
  const text = scrub(JSON.stringify(value, null, 1));
  if (text.length <= MAX_RESULT_CHARS) return text;
  return `${text.slice(0, MAX_RESULT_CHARS)}\n…[cut at ${MAX_RESULT_CHARS} of ${text.length} characters]`;
}

export function createMCPServer(options: CreateMCPServerOptions) {
  const call = async (name: string, args: Args) => {
    let scrub = (text: string) => text;
    const fail = (message: string) => ({
      content: [{ type: "text" as const, text: scrub(message) }],
      isError: true,
    });
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) return fail(`Unknown tool: ${name}`);
    try {
      const config = loadConfig(options.env());
      scrub = scrubber(config.botToken);
      const client = createClient({
        token: config.botToken,
        version: options.version,
        ...(options.fetch ? { fetchImpl: options.fetch } : {}),
        ...(options.sleep ? { sleep: options.sleep } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
      const result = await tool.handler(args, {
        client,
        fence: new Fence(config, client),
        now: options.now ?? Date.now,
      });
      return { content: [{ type: "text" as const, text: render(result, scrub) }] };
    } catch (err) {
      const known =
        err instanceof ConfigError ||
        err instanceof InputError ||
        err instanceof RefusedError ||
        err instanceof DiscordApiError;
      const message = err instanceof Error ? err.message : String(err);
      return fail(known ? message : `${name} failed: ${message}`);
    }
  };

  return {
    registerHandlers: async (server: unknown): Promise<void> => {
      const s = server as ServerLike;
      s.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: TOOLS.map(({ handler: _handler, ...described }) => described),
      }));
      s.setRequestHandler(
        CallToolRequestSchema,
        async (request: { params: { name: string; arguments?: Args } }) =>
          await call(request.params.name, request.params.arguments ?? {}),
      );
    },
  };
}
