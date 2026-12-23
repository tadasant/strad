import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { MemoryBlobStore } from "../src/events/state-store.js";
import type { WebhookTransport } from "../src/events/webhook/transport.js";
import { createMCPServer, type LinearMount } from "../src/server.js";
import { TokenSources } from "../src/token.js";
import { CLIENT_ID, CLIENT_SECRET, FakeLinear } from "./fake-linear.js";

export const T0 = Date.parse("2026-06-01T12:00:00.000Z");

export class TestClock {
  now = T0;
  read = () => this.now;
  advance(ms: number): void {
    this.now += ms;
  }
}

export const APP_ENV = { LINEAR_CLIENT_ID: CLIENT_ID, LINEAR_CLIENT_SECRET: CLIENT_SECRET };
export const eventsEnv = (key: Buffer = randomBytes(32)) => ({
  ...APP_ENV,
  LINEAR_EVENTS_STATE_ENCRYPTION_KEY: key.toString("base64"),
  STRAD_STATE_GCS_BUCKET: "bucket",
  STRAD_STATE_GCS_CLIENT_EMAIL: "state@example.iam.gserviceaccount.com",
  STRAD_STATE_GCS_PRIVATE_KEY: "unused: the store is in memory",
});

export interface World {
  fake: FakeLinear;
  clock: TestClock;
  mount: LinearMount;
  mcp: Client;
  blobs: MemoryBlobStore;
  warnings: string[];
}

const running: FakeLinear[] = [];
export async function stopFakes(): Promise<void> {
  await Promise.all(running.splice(0).map((f) => f.stop()));
}

export async function world(
  opts: {
    env?: Record<string, string | undefined>;
    fake?: FakeLinear;
    clock?: TestClock;
    blobs?: MemoryBlobStore;
    webhookTransport?: WebhookTransport;
    tokens?: TokenSources;
  } = {},
): Promise<World> {
  const clock = opts.clock ?? new TestClock();
  let fake = opts.fake;
  if (!fake) {
    fake = await new FakeLinear(clock.read).start();
    running.push(fake);
  }
  const blobs = opts.blobs ?? new MemoryBlobStore();
  const warnings: string[] = [];
  const mount = createMCPServer({
    version: "0.0.0-test",
    slug: "linear-test",
    env: opts.env ?? APP_ENV,
    apiOrigin: fake.origin,
    tokens: opts.tokens ?? new TokenSources(),
    events: {
      blobs,
      clock: clock.read,
      manualTimers: true,
      warn: (m) => warnings.push(m),
      ...(opts.webhookTransport ? { webhookTransport: opts.webhookTransport } : {}),
    },
  });
  return { fake, clock, mount, mcp: await client(mount), blobs, warnings };
}

export async function client(mount: LinearMount): Promise<Client> {
  const server = new Server({ name: "strad-linear", version: "0" }, { capabilities: { tools: {} } });
  await mount.registerHandlers(server);
  const mcp = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), mcp.connect(b)]);
  return mcp;
}

export async function callText(mcp: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: res.isError === true, text: res.content[0]!.text };
}
export async function ok(mcp: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const { isError, text } = await callText(mcp, name, args);
  if (isError) throw new Error(`${name} failed: ${text}`);
  return JSON.parse(text);
}
export async function refused(mcp: Client, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const { isError, text } = await callText(mcp, name, args);
  if (!isError) throw new Error(`${name} succeeded: ${text}`);
  return text;
}

export interface PollAnswer {
  events: { eventId: string; name: string; timestamp: string; data: Record<string, any> }[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
}
export const request = (mcp: Client, method: string, params: Record<string, unknown> = {}): Promise<any> =>
  mcp.request({ method, params } as never, ResultSchema.passthrough());
export const poll = (
  mcp: Client,
  name: string,
  cursor: string | null,
  args: Record<string, unknown> = {},
): Promise<PollAnswer> => request(mcp, "events/poll", { name, arguments: args, cursor });
