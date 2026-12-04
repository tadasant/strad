import { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { loadConfig, type AppleEndpoints, type ICloudPhotosConfig } from "./config.js";
import type { FetchLike } from "./http.js";
import { logWarning } from "./logging.js";
import { ICloudPhotosService } from "./service.js";
import { GcsBlobStore, type BlobStore } from "./state-store.js";
import { parseToolGroups, registerTools, type ToolGroup } from "./tools.js";

export interface CreateMCPServerOptions {
  version: string;
  /** The environment this instance reads. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  toolGroups?: ToolGroup[];
  /** Injected in tests. Production reads the environment. */
  config?: ICloudPhotosConfig;
  /** Injected in tests. Production writes to GCS. */
  blobs?: BlobStore;
  /** Tests only: a fake Apple. */
  endpoints?: AppleEndpoints;
  fetch?: FetchLike;
  now?: () => number;
  isMediaUrlAllowed?: (url: string) => boolean;
}

/**
 * The factory, in the shape every server in this repo uses.
 *
 * ONE SERVICE PER FACTORY CALL, for the life of the process, built on the
 * first tool call: the bundle host builds a fresh MCP Server per request and
 * calls `registerHandlers` on it, and every one of those shares the session
 * cache built here. Nothing touches Apple or GCS until a tool is called.
 */
export function createMCPServer(options: CreateMCPServerOptions) {
  const env = options.env ?? process.env;
  const server = new Server({ name: "strad-icloud-photos", version: options.version }, { capabilities: { tools: {} } });

  let service: ICloudPhotosService | undefined;
  const getService = (): ICloudPhotosService => {
    if (!service) {
      // Throws a ConfigError naming what is missing; not memoised, so a
      // variable that arrives with a redeploy is picked up.
      const config = options.config ?? loadConfig(env);
      service = new ICloudPhotosService({
        config,
        blobs:
          options.blobs ??
          new GcsBlobStore({
            bucket: config.bucket,
            clientEmail: config.clientEmail,
            privateKey: config.privateKey,
            who: "the iCloud Photos server",
            ...(config.privateKeyVariable ? { privateKeyVariable: config.privateKeyVariable } : {}),
            warn: logWarning,
          }),
        ...(options.endpoints ? { endpoints: options.endpoints } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.isMediaUrlAllowed ? { isMediaUrlAllowed: options.isMediaUrlAllowed } : {}),
      });
    }
    return service;
  };

  const registerHandlers = async (target: Server): Promise<void> => {
    registerTools(target, getService, options.toolGroups ?? parseToolGroups(env.ENABLED_TOOLGROUPS), options.now);
  };

  return { server, registerHandlers };
}
