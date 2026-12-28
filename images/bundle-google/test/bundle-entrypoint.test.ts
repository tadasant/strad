/**
 * `src/index.ts`, the image's own entrypoint, BUILT and spawned: what a
 * malformed body leaves in the log, and what a port it cannot have does.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

const ENTRY = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const CANARY = "sk-live-CANARY-2c70be-DO-NOT-LOG";

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

function start(port: number): { child: ChildProcess; output: () => string } {
  const child = spawn(process.execPath, [ENTRY], {
    env: { PATH: process.env.PATH, PORT: String(port), NODE_ENV: "production" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  child.stdout!.on("data", (d) => (output += d));
  child.stderr!.on("data", (d) => (output += d));
  return { child, output: () => output };
}

async function freePort(): Promise<number> {
  const probe = createServer().listen(0);
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

it("answers a malformed body 400 and never logs it", async () => {
  const port = await freePort();
  const { output } = start(port);
  await vi.waitFor(() => expect(output()).toContain("bundle-google.listening"), { timeout: 15_000 });
  const res = await fetch(`http://127.0.0.1:${port}/gmail`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: `{"value":"${CANARY}",}`,
  });
  expect(res.status).toBe(400);
  await vi.waitFor(() => expect(output()).toContain("the request body did not parse"));
  expect(output()).not.toContain(CANARY);
});

it("exits non-zero, and never claims to listen, on a port that is taken", async () => {
  const holder = createServer().listen(0);
  await once(holder, "listening");
  try {
    const { child, output } = start((holder.address() as AddressInfo).port);
    const [code] = await once(child, "exit");
    expect(code).not.toBe(0);
    expect(output()).toContain("EADDRINUSE");
    expect(output()).not.toContain("bundle-google.listening");
  } finally {
    holder.close();
  }
});
