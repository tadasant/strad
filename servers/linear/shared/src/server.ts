/**
 * The mount: the tools and the events of one Linear app.
 *
 * ONE PER MOUNT, for the life of the process, because it holds the events
 * ingest and the token. The bundle host makes a fresh `Server` for each request
 * and calls `registerHandlers` on it.
 *
 * EVERY RESULT AND EVERY ERROR IS SCRUBBED of the client secret, the app's
 * tokens and the webhook signing secret before it leaves, and then cut to
 * {@link MAX_RESULT_CHARS}: cut first, half a secret could survive.
 */
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { LinearClient } from "./client.js";
import { loadConfig, missingCredentials, type EnvLike } from "./config.js";
import { ConfigError, InputError, LinearApiError, LinearAuthError } from "./errors.js";
import type { InboundAnswer, InboundRequest } from "./events/inbound.js";
import { LinearEventsIngest, type IngestDeps } from "./events/ingest.js";
import { registerEventHandlers } from "./events/protocol.js";
import { scrubValues, TokenSources, type TokenSource } from "./token.js";
import { TOOLS } from "./tools.js";

export const MAX_RESULT_CHARS = 60_000;

/** Shared by every mount in the process: two slugs on one app hold one token. */
const processTokens = new TokenSources();

export interface CreateMCPServerOptions {
  version: string;
  /** One slug's view of the container's environment. */
  env: EnvLike;
  slug?: string;
  /** Tests only, from here down. */
  fetch?: typeof fetch;
  apiOrigin?: string;
  timeoutMs?: number;
  tokens?: TokenSources;
  events?: Partial<Pick<IngestDeps, "blobs" | "webhookTransport" | "clock" | "manualTimers" | "warn">>;
}

export interface LinearMount {
  /** Why no tool can work, or null. */
  degraded: string | null;
  missing: string[];
  events: LinearEventsIngest;
  registerHandlers: (server: unknown) => Promise<void>;
  /** A delivery from Linear's own webhook. */
  receiveWebhook: (request: InboundRequest) => InboundAnswer;
  close: () => Promise<void>;
}

export function createMCPServer(options: CreateMCPServerOptions): LinearMount {
  const { env } = options;
  const missing = missingCredentials(env);
  let tokens: TokenSource | null = null;
  let client: LinearClient | null = null;
  let problem: string | null = null;
  const http = {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.apiOrigin ? { apiOrigin: options.apiOrigin } : {}),
  };
  try {
    tokens = (options.tokens ?? processTokens).for(loadConfig(env), {
      ...http,
      ...(options.events?.clock ? { clock: options.events.clock } : {}),
    });
    client = new LinearClient({
      tokens,
      ...http,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
  } catch (err) {
    problem = err instanceof Error ? err.message : String(err);
  }

  const events = new LinearEventsIngest({
    env,
    slug: options.slug ?? "linear",
    client,
    clientProblem: problem,
    ...(tokens ? { clientId: tokens.config.clientId } : {}),
    ...options.events,
  });

  const scrub = (text: string) => scrubValues(tokens ? tokens.scrub(text) : text, events.secrets());

  const call = async (name: string, args: unknown) => {
    const fail = (message: string) => ({
      content: [{ type: "text" as const, text: scrub(message) }],
      isError: true,
    });
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) return fail(`Unknown tool: ${name}`);
    try {
      // The status tool is how an unconfigured mount explains itself.
      if (!client && name !== "get_events_status") throw new ConfigError(problem ?? "Linear is not configured.");
      const result = await tool.handler(args, { client: client!, eventsStatus: () => events.status() });
      return { content: [{ type: "text" as const, text: cut(scrub(JSON.stringify(result, null, 2) ?? "null")) }] };
    } catch (err) {
      const known =
        err instanceof ConfigError ||
        err instanceof InputError ||
        err instanceof LinearApiError ||
        err instanceof LinearAuthError;
      const message = err instanceof Error ? err.message : String(err);
      return fail(known ? message : `${name} failed: ${message}`);
    }
  };

  return {
    missing,
    degraded: missing.length > 0 ? null : problem,
    events,
    registerHandlers: async (target) => {
      const server = target as Server;
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: TOOLS.map(({ handler: _handler, ...described }) => described) as never,
      }));
      server.setRequestHandler(CallToolRequestSchema, async (request) =>
        call(request.params.name, request.params.arguments ?? {}),
      );
      registerEventHandlers(server, events);
    },
    receiveWebhook: (request) => events.receive(request),
    close: () => events.close(),
  };
}

function cut(text: string): string {
  if (text.length <= MAX_RESULT_CHARS) return text;
  return (
    text.slice(0, MAX_RESULT_CHARS) +
    `\n…[cut at ${MAX_RESULT_CHARS} of ${text.length} characters. Ask for less: a smaller limit, or fewer fields ` +
    "with query_graphql.]"
  );
}
