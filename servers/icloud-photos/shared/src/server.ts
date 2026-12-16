import { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { loadConfig, loadDownloadLink, type AppleEndpoints, type DownloadLinkConfig, type ICloudPhotosConfig } from "./config.js";
import { DownloadLinks, type DownloadOutcome } from "./download-link.js";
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

/**
 * What two factory calls in ONE process share so they are one session in
 * memory too, not just in the store: a logout or a sign-in on either mount
 * applies to the other at once, and a lapsed session is revived once rather
 * than raced by both. Pass the same object to both calls.
 */
export interface SessionGroup {
  session?: ICloudSession;
}

export const newSessionGroup = (): SessionGroup => ({});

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
  /** Injected in tests. Production reads the environment. */
  downloadLink?: DownloadLinkConfig;
  /** Shared with the other app's factory call in this process. Default: a group of one. */
  group?: SessionGroup;
}

/**
 * The factory, in the shape every server in this repo uses.
 *
 * ONE SESSION PER GROUP, for the life of the process, built on the
 * first tool call: the bundle host builds a fresh MCP Server per request and
 * calls `registerHandlers` on it, and every one of those shares the session
 * cache built here. Nothing touches Apple or GCS until a tool is called.
 *
 * The Photos mount and the Notes mount are two factory calls over the same
 * environment and one `group`, so they read the same Apple ID, key and prefix —
 * the same sealed session object — through the same in-memory session, and a
 * sign-in or a logout through either applies to both at once.
 */
export function createMCPServer(options: CreateMCPServerOptions) {
  const env = options.env ?? process.env;
  const app = options.app ?? "photos";
  const server = new Server(
    { name: app === "notes" ? "strad-icloud-notes" : "strad-icloud-photos", version: options.version },
    { capabilities: { tools: {} } },
  );

  const group = options.group ?? newSessionGroup();
  const getSession = (): ICloudSession => {
    if (!group.session) {
      // Throws a ConfigError naming what is missing; not memoised, so a
      // variable that arrives with a redeploy is picked up.
      const config = options.config ?? loadConfig(env);
      group.session = new ICloudSession({
        config,
        blobs:
          options.blobs ??
          new GcsBlobStore({
            bucket: config.bucket,
            clientEmail: config.clientEmail,
            privateKey: config.privateKey,
            who: "the iCloud Photos and Notes servers",
            ...(config.privateKeyVariable ? { privateKeyVariable: config.privateKeyVariable } : {}),
            warn: logWarning,
          }),
        ...(options.endpoints ? { endpoints: options.endpoints } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.now ? { now: options.now } : {}),
      });
    }
    return group.session;
  };

  let photos: ICloudPhotosService | undefined;
  const getPhotos = (): ICloudPhotosService =>
    (photos ??= new ICloudPhotosService(getSession(), {
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.isMediaUrlAllowed ? { isMediaUrlAllowed: options.isMediaUrlAllowed } : {}),
    }));

  // One for the life of the mount: it is what remembers which links were used.
  // Throws a ConfigError when this deployment cannot serve a link.
  let links: DownloadLinks | undefined;
  const getLinks = (): DownloadLinks =>
    (links ??= new DownloadLinks(options.downloadLink ?? loadDownloadLink(env), getSession().appleId, options.now));

  /** The bundle host's `/icloud-photos/download/:token`. The Notes mount makes no links and has no such route. */
  const handleDownload = async (token: string): Promise<DownloadOutcome> => {
    let mine: DownloadLinks;
    try {
      mine = getLinks();
    } catch {
      return { ok: false, status: 404, error: "This deployment does not serve video downloads." };
    }
    return mine.serve(token, getPhotos);
  };

  let notes: ICloudNotesService | undefined;
  const getNotes = (): ICloudNotesService => (notes ??= new ICloudNotesService(getSession(), options.now ? { now: options.now } : {}));

  const registerHandlers = async (target: Server): Promise<void> => {
    const groups = options.toolGroups ?? parseToolGroups(env.ENABLED_TOOLGROUPS);
    if (app === "notes") registerNotesTools(target, getNotes, groups, options.now);
    else registerTools(target, getPhotos, groups, options.now, getLinks);
  };

  return { server, registerHandlers, handleDownload };
}
