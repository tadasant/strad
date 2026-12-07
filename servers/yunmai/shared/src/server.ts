import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { createClient, YunmaiApiError } from "./client.js";
import { ConfigError, loadConfig, missingCredentials } from "./config.js";
import { InputError, TOOLS } from "./tools.js";

/**
 * The mount: one read-only tool over one Yunmai account.
 *
 * CREDENTIALS ARE READ PER CALL from the environment this server was GIVEN —
 * one slug's view in the strad bundle — never from a global. `tools/list` needs
 * none, so an unconfigured mount still shows what it would offer.
 *
 * NO SECRET LEAVES. No result or message is built from the password or a
 * token. Error text, which can carry Yunmai's own words, is also scrubbed of
 * the password and the base64 username before it is returned. A result is not
 * scrubbed: it carries numbers and dates, which a numeric password could match.
 */

type Env = Readonly<Record<string, string | undefined>>;

export interface CreateMCPServerOptions {
  version: string;
  /** ONE slug's view of the container environment. */
  env?: Env;
  /** Injected in tests. Production uses the global. */
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

interface ServerLike {
  setRequestHandler: (schema: unknown, handler: (request: never) => unknown) => void;
}

/** Removes every occurrence of each secret, longest first. */
export function scrubber(secrets: readonly string[]): (text: string) => string {
  const list = secrets.filter((s) => s && s.length >= 4).sort((a, b) => b.length - a.length);
  return (text) => list.reduce((t, s) => t.split(s).join("[redacted]"), text);
}

export function createMCPServer(options: CreateMCPServerOptions) {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;

  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) {
      return { content: [{ type: "text" as const, text: `Unknown tool: ${name}. This server offers: ${TOOLS.map((t) => t.name).join(", ")}.` }], isError: true };
    }
    let scrub = (text: string) => text;
    try {
      const config = loadConfig(env);
      scrub = scrubber([config.password, Buffer.from(config.username).toString("base64")]);
      const client = createClient(config, {
        ...(options.fetch ? { fetchImpl: options.fetch } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        now,
      });
      const result = await tool.handler(args, { client, config, now });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        structuredContent: result as Record<string, unknown>,
      };
    } catch (error) {
      const known = error instanceof ConfigError || error instanceof InputError || error instanceof YunmaiApiError;
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text" as const, text: scrub(known ? message : `${name} failed: ${message}`) }], isError: true };
    }
  };

  return {
    /** Which required variables are absent; empty when the mount is configured. */
    missing: missingCredentials(env),
    registerHandlers: async (server: unknown): Promise<void> => {
      const s = server as ServerLike;
      s.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })),
      }));
      s.setRequestHandler(CallToolRequestSchema, async (request: { params: { name: string; arguments?: Record<string, unknown> } }) =>
        call(request.params.name, request.params.arguments ?? {}),
      );
    },
  };
}
