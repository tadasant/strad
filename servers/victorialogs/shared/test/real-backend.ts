/**
 * A REAL Grafana, with the real VictoriaLogs plugin, in front of a real
 * VictoriaLogs — for count-logs.integration.test.ts.
 *
 * `count_logs` promises that no log text gets out, and a fake backend can only
 * leak in the ways its author thought of. So the suite starts its own, in
 * Docker, as servers/postgres does. Every hosted Ubuntu runner has Docker.
 *
 * There is no "skip if Docker is missing". A security suite that passes because
 * it never ran is the failure it exists to prevent. `vitest run
 * test/count-logs.test.ts` is the half that needs no Docker.
 *
 * Three pinned versions. The plugin comes from its GitHub release, installed by
 * Grafana itself, so nothing is mounted from the host.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";

export const GRAFANA_IMAGE = "grafana/grafana:13.0.16";
export const VICTORIALOGS_IMAGE = "victoriametrics/victoria-logs:v1.56.0";
export const PLUGIN_VERSION = "v0.36.1";
const PLUGIN_ID = "victoriametrics-logs-datasource";
export const DATASOURCE_UID = "logs";

export interface Backend {
  /** Grafana's origin, as this process reaches it. */
  grafana: string;
  /** VictoriaLogs' origin, for seeding and for asking it things directly. */
  logs: string;
  /** A service-account token with the Viewer role. */
  viewerToken: string;
  stop: () => void;
}

function docker(...args: string[]): string {
  return execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** A registry that hiccups once should not fail a pull request. */
async function pull(image: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      docker("image", "inspect", image);
      return;
    } catch {
      // Not here yet.
    }
    try {
      docker("pull", "-q", image);
      return;
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((r) => setTimeout(r, attempt * 5_000));
    }
  }
}

function origin(id: string, port: number): string {
  const mapped = docker("port", id, `${port}/tcp`).split("\n")[0]!;
  return `http://127.0.0.1:${mapped.slice(mapped.lastIndexOf(":") + 1)}`;
}

/** Poll `ready` until it says yes. */
export async function until(what: string, ms: number, ready: () => Promise<boolean>) {
  const deadline = Date.now() + ms;
  let last: unknown = "not ready";
  while (Date.now() < deadline) {
    try {
      if (await ready()) return;
    } catch (error) {
      last = error;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${what} never became ready: ${String(last)}`);
}

export async function startBackend(): Promise<Backend> {
  const run = `count-logs-${randomBytes(6).toString("hex")}`;
  const password = randomBytes(12).toString("hex");
  const started: string[] = [];
  const stop = () => {
    for (const id of started) {
      try {
        docker("rm", "-f", "-v", id);
      } catch {
        // Already gone.
      }
    }
    try {
      docker("network", "rm", run);
    } catch {
      // Never created, or already gone.
    }
  };

  try {
    await pull(VICTORIALOGS_IMAGE);
    await pull(GRAFANA_IMAGE);
    docker("network", "create", run);
    const logsId = docker(
      "run", "-d", "--network", run, "--network-alias", "logs",
      "-p", "127.0.0.1::9428", VICTORIALOGS_IMAGE,
    );
    started.push(logsId);
    const release =
      `https://github.com/VictoriaMetrics/victorialogs-datasource/releases/download/` +
      `${PLUGIN_VERSION}/${PLUGIN_ID}-${PLUGIN_VERSION}.zip`;
    const grafanaId = docker(
      "run", "-d", "--network", run, "-p", "127.0.0.1::3000",
      "-e", `GF_SECURITY_ADMIN_PASSWORD=${password}`,
      "-e", `GF_PLUGINS_PREINSTALL_SYNC=${PLUGIN_ID}@${PLUGIN_VERSION.slice(1)}@${release}`,
      "-e", `GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS=${PLUGIN_ID}`,
      "-e", "GF_ANALYTICS_REPORTING_ENABLED=false",
      GRAFANA_IMAGE,
    );
    started.push(grafanaId);

    const logs = origin(logsId, 9428);
    const grafana = origin(grafanaId, 3000);
    await until("VictoriaLogs", 60_000, async () => (await fetch(`${logs}/health`)).ok);
    await until("Grafana", 120_000, async () => (await fetch(`${grafana}/api/health`)).ok);

    const admin = async (path: string, body: unknown): Promise<any> => {
      const response = await fetch(grafana + path, {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`${path}: ${response.status} ${text}`);
      return JSON.parse(text);
    };
    await admin("/api/datasources", {
      name: "logs", uid: DATASOURCE_UID, type: PLUGIN_ID, access: "proxy",
      url: "http://logs:9428",
    });
    const account = await admin("/api/serviceaccounts", { name: "counter", role: "Viewer" });
    const token = await admin(`/api/serviceaccounts/${account.id}/tokens`, { name: "t" });
    return { grafana, logs, viewerToken: token.key, stop };
  } catch (error) {
    for (const id of started) {
      try {
        process.stderr.write(`${docker("logs", "--tail", "30", id)}\n`);
      } catch {
        // The original error is the one to report.
      }
    }
    stop();
    throw error;
  }
}
