import { ENV, GITHUB_ENV_NAMES } from "./config.js";
import { GITHUB_EVENTS_OWN_ENV_NAMES } from "./events/config.js";
export { createMCPServer, type CreateMCPServerOptions, type GitHubMount } from "./server.js";

export { GITHUB_ENV_NAMES };
/** Every name of GitHub's this tree reads. The host reads each under the slug's own name only. */
export const GITHUB_OWN_ENV_NAMES: readonly string[] = [...Object.values(ENV), ...GITHUB_EVENTS_OWN_ENV_NAMES];
