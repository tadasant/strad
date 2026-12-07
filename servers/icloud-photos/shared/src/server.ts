import { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { loadConfig, type AppleEndpoints, type ICloudPhotosConfig } from "./config.js";
import type { FetchLike } from "./http.js";
import { logWarning } from "./logging.js";
import { ICloudNotesService } from "./notes-service.js";
import { registerNotesTools } from "./notes-tools.js";
import { ICloudPhotosService } from "./service.js";
import { ICloudSession } from "./session.js";
import { GcsBlobStore, type BlobStore } from "./state-store.js";
import { parseToolGroups, registerTools, type ToolGroup } from "./tools.js";

/** Which mount: the photo library, or the notes. Both read the same sealed session. */
export type ICloudApp = "photos" | "notes";

export interface CreateMCPServerOptions {
  version: string;
  /** Default `photos`. */
  app?: ICloudApp;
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
 * ONE SESSION PER FACTORY CALL, for the life of the process, built on the
 * first tool call: the bundle host builds a fresh MCP Server per request and
 * calls `registerHandlers` on it, and every one of those shares the session
 * cache built here. Nothing touches Apple or GCS until a tool is called.
 *
 * The Photos mount and the Notes mount are two factory calls over the same
 * environment, so they read the same Apple ID, key and prefix — the same
 * sealed session object — and a sign-in through either serves both.
 */
export function createMCPServer(options: CreateMCPServerOptions) {
  const env = options.env ?? process.env;
  const app = options.app ?? "photos";
  const server = new Server(
    { name: app === "notes" ? "strad-icloud-notes" : "strad-icloud-photos", version: options.version },
    { capabilities: { tools: {} } },
  );

  let session: ICloudSession | undefined;
  const getSession = (): ICloudSession => {
    if (!session) {
      // Throws a ConfigError naming what is missing; not memoised, so a
      // variable that arrives with a redeploy is picked up.
      const config = options.config ?? loadConfig(env);
      session = new ICloudSession({
        config,
        blobs:
          options.blobs ??
          new GcsBlobStore({
            bucket: config.bucket,
            clientEmail: config.clientEmail,
            privateKey: config.privateKey,
            who: app === "notes" ? "the iCloud Notes server" : "the iCloud Photos server",
            ...(config.privateKeyVariable ? { privateKeyVariable: config.privateKeyVariable } : {}),
            warn: logWarning,
          }),
        ...(options.endpoints ? { endpoints: options.endpoints } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.now ? { now: options.now } : {}),
      });
    }
    return session;
  };

  let photos: ICloudPhotosService | undefined;
  const getPhotos = (): ICloudPhotosService =>
    (photos ??= new ICloudPhotosService(getSession(), {
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.isMediaUrlAllowed ? { isMediaUrlAllowed: options.isMediaUrlAllowed } : {}),
    }));

  let notes: ICloudNotesService | undefined;
  const getNotes = (): ICloudNotesService => (notes ??= new ICloudNotesService(getSession(), options.now ? { now: options.now } : {}));

  const registerHandlers = async (target: Server): Promise<void> => {
    const groups = options.toolGroups ?? parseToolGroups(env.ENABLED_TOOLGROUPS);
    if (app === "notes") registerNotesTools(target, getNotes, groups, options.now);
    else registerTools(target, getPhotos, groups, options.now);
  };

  return { server, registerHandlers };
}
