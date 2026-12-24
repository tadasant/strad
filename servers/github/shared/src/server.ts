/**
 * The mount: the tools and the events of one GitHub App.
 *
 * ONE PER MOUNT, for the life of the process, because it holds the events
 * ingest and the tokens. The bundle host makes a fresh `Server` for each request
 * and calls `registerHandlers` on it.
 *
 * EVERY RESULT AND EVERY ERROR IS SCRUBBED of the private key, the App's tokens
 * and the webhook secret before it leaves, and then cut to
 * {@link MAX_RESULT_CHARS}: cut first, half a secret could survive.
 */
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { AppAuth, scrubValues } from "./auth.js";
import { GitHubClient } from "./client.js";
import { configuredRepo, loadConfig, missingCredentials, type EnvLike } from "./config.js";
import { ConfigError, GitHubApiError, InputError } from "./errors.js";
import type { InboundAnswer, InboundRequest } from "./events/inbound.js";
import { GitHubEventsIngest, type IngestDeps } from "./events/ingest.js";
import { registerEventHandlers } from "./events/protocol.js";
import { TOOLS } from "./tools.js";

export const MAX_RESULT_CHARS = 60_000;

export interface CreateMCPServerOptions {
  version: string;
  /** One slug's view of the container's environment. */
  env: EnvLike;
  slug?: string;
  /** Tests only, from here down. */
  fetch?: typeof fetch;
  apiOrigin?: string;
  timeoutMs?: number;
  events?: Partial<Pick<IngestDeps, "blobs" | "webhookTransport" | "clock" | "manualTimers" | "warn">>;
}

export interface GitHubMount {
  /** Why no tool can work, or null. */
  degraded: string | null;
  missing: string[];
  events: GitHubEventsIngest;
  registerHandlers: (server: unknown) => Promise<void>;
  /** A delivery from the App's webhook. */
  receiveWebhook: (request: InboundRequest) => InboundAnswer;
  close: () => Promise<void>;
}

export function createMCPServer(options: CreateMCPServerOptions): GitHubMount {
  const { env } = options;
  const missing = missingCredentials(env);
  let auth: AppAuth | null = null;
  let client: GitHubClient | null = null;
  let problem: string | null = null;
  const clock = options.events?.clock;
  try {
    auth = new AppAuth(loadConfig(env), {
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.apiOrigin ? { apiOrigin: options.apiOrigin } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(clock ? { clock } : {}),
    });
    client = new GitHubClient(auth, clock);
  } catch (err) {
    problem = err instanceof Error ? err.message : String(err);
  }

  const events = new GitHubEventsIngest({
    env,
    slug: options.slug ?? "github",
    client,
    clientProblem: problem,
    ...(auth ? { repos: auth.config.repos } : {}),
    ...options.events,
  });

  const scrub = (text: string) => scrubValues(auth ? auth.scrub(text) : text, events.secrets());

  const call = async (name: string, args: unknown) => {
    const fail = (message: string) => ({
      content: [{ type: "text" as const, text: scrub(message) }],
      isError: true,
    });
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) return fail(`Unknown tool: ${name}`);
    try {
      // The status tool is how an unconfigured mount explains itself.
      if (!client && name !== "get_events_status") throw new ConfigError(problem ?? "GitHub is not configured.");
      const result = await tool.handler(args, {
        client: client!,
        repo: (name) => configuredRepo(auth!.config.repos, name),
        eventsStatus: () => events.status(),
      });
      return { content: [{ type: "text" as const, text: cut(scrub(JSON.stringify(result, null, 2) ?? "null")) }] };
    } catch (err) {
      const known =
        err instanceof ConfigError ||
        err instanceof InputError ||
        err instanceof GitHubApiError;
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
    `\n…[cut at ${MAX_RESULT_CHARS} of ${text.length} characters. Ask for fewer comments, or page ` +
    "through them with list_comments.]"
  );
}
