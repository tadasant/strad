import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { loadConfig, zoneLogin, type Env, type ZoneLogin } from "./config.js";
import { hideCardNumbers } from "./masking.js";
import { Sessions, type SessionsOptions } from "./sessions.js";
import { explain, TOOLS, type Content } from "./tools.js";

/**
 * The mount: one set of browser sessions behind nine tools.
 *
 * BUILT ONCE PER PROCESS. The host registers these handlers on a new MCP server
 * for every request, and the sessions live in the closure, which is what lets a
 * click reach the page an earlier request opened.
 *
 * NOTHING IS LOGGED, here or in the modules this uses. A call's arguments can be
 * a card number.
 */

export interface CreateMCPServerOptions extends SessionsOptions {
  version: string;
  /** ONE slug's view of the container environment, taken afresh on each open. */
  env?: () => Env;
  /** Injected in tests. Production uses the global. */
  fetch?: typeof fetch;
}

interface ServerLike {
  setRequestHandler: (schema: unknown, handler: (request: never, extra: never) => unknown) => void;
}

/** Removes every occurrence of each secret, longest first. */
function scrub(text: string, secrets: Iterable<string>): string {
  return [...secrets]
    .filter((s) => s.length >= 4)
    .sort((a, b) => b.length - a.length)
    .reduce((t, s) => t.split(s).join("[redacted]"), text);
}

export function createMCPServer(options: CreateMCPServerOptions) {
  const env = options.env ?? (() => process.env);
  const sessions = new Sessions(options);

  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ content: Content[]; isError?: boolean }> => {
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) {
      return { content: [{ type: "text", text: `Unknown tool: ${name}. This server offers: ${TOOLS.map((t) => t.name).join(", ")}.` }], isError: true };
    }
    const secrets = new Set<string>();
    const login = async (): Promise<ZoneLogin> => {
      const config = loadConfig(env());
      if (config.kind === "api-key") secrets.add(config.apiKey);
      const found = await zoneLogin(config, options.fetch);
      secrets.add(found.password);
      return found;
    };
    try {
      return { content: await tool.handler(args, { sessions, login, ...(signal ? { signal } : {}) }) };
    } catch (error) {
      return { content: [{ type: "text", text: hideCardNumbers(scrub(explain(error, name).message, secrets)) }], isError: true };
    }
  };

  return {
    /** Live sessions, for tests. */
    sessionCount: () => sessions.size,
    /** Ends every browser, so a deploy leaves none for BrightData to time out. */
    close: () => sessions.closeAll(),
    registerHandlers: async (server: unknown): Promise<void> => {
      const s = server as ServerLike;
      s.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })),
      }));
      s.setRequestHandler(CallToolRequestSchema, async (request: { params: { name: string; arguments?: Record<string, unknown> } }, extra: { signal?: AbortSignal }) =>
        call(request.params.name, request.params.arguments ?? {}, extra.signal),
      );
    },
  };
}
