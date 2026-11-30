/**
 * The reach client: how this server calls OTHER strad slugs.
 *
 * strad core serves `${STRAD_CORE_URL}/_strad/reach/diet-tracker/mcp` — a
 * stateless streamable-HTTP MCP endpoint offering exactly the tools this slug's
 * `reaches:` grant names, namespaced `<target>__<tool>`, with the spreadsheet id
 * pinned. Authentication is the component token core hands every bundle
 * container. The rules are core's: `src/config/reach.ts` and
 * `src/http/reach.ts` in the strad repo.
 *
 * `ReachClient` is an interface so the tests can supply a fake; nothing above
 * `sheet.ts` knows it is talking HTTP. Copied in shape from the housing servers
 * in tadasant-internal, which were the first flow-through sources.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ReachConfig } from "./config.js";

export interface ReachResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface ReachClient {
  callTool(name: string, args: Record<string, unknown>): Promise<ReachResult>;
  /** Release the connection. Called once per tool invocation. */
  close(): Promise<void>;
}

/** One reach client per tool invocation. */
export type ReachFactory = () => ReachClient;

/** A reach call failed. `tool` is the namespaced name, so the message says which grant. */
export class ReachError extends Error {
  constructor(
    readonly tool: string,
    message: string,
  ) {
    super(message);
    this.name = "ReachError";
  }
}

/**
 * The real client. Connects on first use and reuses that one connection for the
 * rest of the invocation, so a cold load's several reads share one handshake.
 */
export class HttpReachClient implements ReachClient {
  private client: Promise<Client> | undefined;

  constructor(
    private readonly config: ReachConfig,
    private readonly version: string,
  ) {}

  private connect(): Promise<Client> {
    this.client ??= (async () => {
      const client = new Client({ name: "diet-tracker", version: this.version });
      const transport = new StreamableHTTPClientTransport(this.config.endpoint, {
        requestInit: { headers: { Authorization: `Bearer ${this.config.token}` } },
      });
      await client.connect(transport);
      return client;
    })();
    return this.client;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ReachResult> {
    let client: Client;
    try {
      client = await this.connect();
    } catch (err) {
      this.client = undefined;
      throw new ReachError(
        name,
        `Could not connect to strad core's reach endpoint: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      return (await client.callTool({ name, arguments: args })) as ReachResult;
    } catch (err) {
      throw new ReachError(name, err instanceof Error ? err.message : String(err));
    }
  }

  async close(): Promise<void> {
    const pending = this.client;
    this.client = undefined;
    if (pending) await pending.then((c) => c.close()).catch(() => {});
  }
}

/** The first text item of a result, which is where every target tool puts its payload. */
export function resultText(result: ReachResult): string {
  return (result.content ?? []).find((c) => c.type === "text")?.text ?? "";
}

/** Call a tool and throw a `ReachError` if the TARGET reported an error. */
export async function callOrThrow(
  reach: ReachClient,
  name: string,
  args: Record<string, unknown>,
): Promise<ReachResult> {
  const result = await reach.callTool(name, args);
  if (result.isError) {
    throw new ReachError(name, resultText(result) || "the tool reported an error with no text");
  }
  return result;
}
