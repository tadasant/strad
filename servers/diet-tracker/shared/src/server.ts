import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import {
  ConfigError,
  journalPageId,
  loadReachConfig,
  loadSheetTargets,
  missingConfig,
  notionSlug,
  nutritionSlug,
  scaleSlug,
  storeKind,
  timeZone,
} from "./config.js";
import { APP_LIST_ENTRY, readApp } from "./resources.js";
import { ReachError, HttpReachClient, type ReachFactory } from "./reach.js";
import { SheetStore } from "./sheet.js";
import { MemoryStore, type Store } from "./store.js";
import { DatabaseError } from "./nutrition.js";
import { newScaleSyncState, ScaleError } from "./scale.js";
import { FatSecretWriteError, InputError, TOOLS, defaultNewId, type ToolContext } from "./tools.js";

/**
 * The mount: eighteen tools over one diary, its recipes and the food database, and the app (`resources.ts`) that
 * `get_day` names. The mount must declare the `resources` capability.
 *
 * The STORE IS BUILT ON FIRST USE and kept for the life of the process — the
 * sheet store's cache is the point of it. Configuration is read then, not at
 * boot, so a mount with no spreadsheet id still lists its tools and every call
 * says which variable is missing.
 */

type Env = Readonly<Record<string, string | undefined>>;

export interface CreateMCPServerOptions {
  version: string;
  /** ONE slug's view of the container environment. */
  env?: Env;
  /** Injected in tests; production reaches core over HTTP. */
  reach?: ReachFactory;
  /** Injected in tests; production builds one from the environment. */
  store?: Store;
  now?: () => Date;
  newId?: () => string;
}

interface ServerLike {
  setRequestHandler: (schema: unknown, handler: (request: never) => unknown) => void;
}

export function buildStore(env: Env, version: string, reach?: ReachFactory, now?: () => number): Store {
  if (storeKind(env) === "memory") return new MemoryStore();
  const targets = loadSheetTargets(env);
  const factory: ReachFactory = reach ?? (() => new HttpReachClient(loadReachConfig(env), version));
  return new SheetStore({ targets, reach: factory, now });
}

export function createMCPServer(options: CreateMCPServerOptions) {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  let store: Store | undefined = options.store;

  const ctx: ToolContext = {
    store: () => (store ??= buildStore(env, options.version, options.reach, () => now().getTime())),
    timeZone: () => timeZone(env),
    now,
    newId: options.newId ?? defaultNewId,
    reach: options.reach ?? (() => new HttpReachClient(loadReachConfig(env), options.version)),
    nutritionSlug: () => nutritionSlug(env),
    notionSlug: () => notionSlug(env),
    journalPageId: () => journalPageId(env),
    scaleSlug: () => scaleSlug(env),
    scaleState: newScaleSyncState(),
  };

  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) {
      return {
        content: [{ type: "text" as const, text: `Unknown tool: ${name}. This server offers: ${TOOLS.map((t) => t.name).join(", ")}.` }],
        isError: true,
      };
    }
    try {
      const result = await tool.handler(args, ctx);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        structuredContent: result as Record<string, unknown>,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      let text: string;
      if (error instanceof InputError || error instanceof ConfigError || error instanceof FatSecretWriteError || error instanceof DatabaseError || error instanceof ScaleError) text = message;
      else if (error instanceof ReachError) {
        const what = error.tool.startsWith(`${nutritionSlug(env)}__`)
          ? "The food database"
          : error.tool.startsWith(`${notionSlug(env)}__`)
            ? "The Cooking Journal"
            : scaleSlug(env) && error.tool.startsWith(`${scaleSlug(env)}__`)
              ? "The smart scale"
              : "The diary's sheet";
        text =
          `${what} could not be reached (${error.tool}): ${message}. If this says the tool is ` +
          `not granted, the slug's reaches: grant or the target's reachableFrom: is missing.`;
      } else text = `${name} failed: ${message}`;
      return { content: [{ type: "text" as const, text }], isError: true };
    }
  };

  return {
    /** Which variables are missing; empty when the mount is configured. */
    missing: missingConfig(env),
    registerHandlers: async (server: unknown): Promise<void> => {
      const s = server as ServerLike;
      s.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          // With a scale configured, get_body files its new weigh-ins before it reads: not read-only.
          annotations: t.name === "get_body" && scaleSlug(env) ? { ...t.annotations, readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } : t.annotations,
          ...(t._meta ? { _meta: t._meta } : {}),
        })),
      }));
      s.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [APP_LIST_ENTRY] }));
      s.setRequestHandler(ReadResourceRequestSchema, async (request: { params: { uri: string } }) => {
        const read = readApp(request.params.uri);
        if (!read) throw new Error(`Unknown resource: ${request.params.uri}. This server serves ${APP_LIST_ENTRY.uri}.`);
        return read;
      });
      s.setRequestHandler(CallToolRequestSchema, async (request: { params: { name: string; arguments?: Record<string, unknown> } }) =>
        call(request.params.name, request.params.arguments ?? {}),
      );
    },
  };
}
