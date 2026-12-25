import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { answerIfCut } from "../src/gateway/adapters/cut-stream.ts";
import { HttpServerAdapter } from "../src/gateway/adapters/http.ts";

/**
 * A response stream that dies after its headers fails its own request at once,
 * and nobody else's. Without this the request waits out the slug's `timeoutMs`.
 */

const REQUEST = JSON.stringify({ method: "x", jsonrpc: "2.0", id: 7 });
const SSE = { "content-type": "text/event-stream" };

/** A body that sends `chunks`, then ends, or errors with `error`. */
function sse(chunks: string[], error?: Error): Response {
  const parts = chunks.map((c) => new TextEncoder().encode(c));
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = parts.shift();
        if (next) controller.enqueue(next);
        else if (error) controller.error(error);
        else controller.close();
      },
    }),
    { status: 200, headers: SSE },
  );
}

const appended = (text: string): unknown => {
  const data = text.split("\n").findLast((l) => l.startsWith("data: "));
  return data && (JSON.parse(data.slice(6)) as unknown);
};

describe("answerIfCut", () => {
  it.each([
    ["ends", undefined],
    ["errors", new TypeError("terminated")],
  ])("answers the request when the body %s", async (_how, error) => {
    const out = answerIfCut(sse([": hi\n\n"], error), { body: REQUEST });
    const text = await out.text();
    expect(text.startsWith(": hi\n\n")).toBe(true);
    expect(appended(text)).toMatchObject({ id: 7, error: { code: -32000 } });
  });

  it("leaves a resumable stream alone, however its id is chunked", async () => {
    for (const chunks of [
      ["id: 1\ndata:\n\n"],
      [": hi\n", "\ni", "d", ": 1\ndata:\n\n"],
      ["data: {}\r\nid", ":1\r\n\r\n"],
    ]) {
      const out = answerIfCut(sse(chunks), { body: REQUEST });
      expect(await out.text()).toBe(chunks.join(""));
    }
    await expect(
      answerIfCut(sse(["id: 1\n\n"], new TypeError("terminated")), {
        body: REQUEST,
      }).text(),
    ).rejects.toThrow("terminated");
  });

  it("answers when the event carrying the id never finished", async () => {
    const out = answerIfCut(sse(["data: x\n\nid: 1\n"]), { body: REQUEST });
    expect(appended(await out.text())).toMatchObject({ id: 7 });
  });

  it("does not take text inside a data line for an event id", async () => {
    const out = answerIfCut(sse(["data: a id: 1\n", "data:id: 2\n\n"]), {
      body: REQUEST,
    });
    expect(appended(await out.text())).toMatchObject({ id: 7 });
  });

  it("leaves a stream its own signal ended to whoever fired it", async () => {
    const out = answerIfCut(sse([], new DOMException("gone", "AbortError")), {
      body: REQUEST,
      signal: AbortSignal.abort(),
    });
    await expect(out.text()).rejects.toThrow("gone");
  });

  it("returns anything but one request answered with SSE as it came", () => {
    const json = Response.json({});
    expect(answerIfCut(json, { body: REQUEST })).toBe(json);
    const refused = new Response("no", { status: 503, headers: SSE });
    expect(answerIfCut(refused, { body: REQUEST })).toBe(refused);
    for (const body of [undefined, "[]", '{"method":"note"}', "not json"]) {
      const res = sse([]);
      expect(answerIfCut(res, { body })).toBe(res);
    }
  });

  it("cancels the upstream body when its reader is cancelled", async () => {
    let cancelled = false;
    const source = new Response(
      new ReadableStream({ cancel: () => void (cancelled = true) }),
      { headers: SSE },
    );
    await answerIfCut(source, { body: REQUEST }).body!.cancel();
    expect(cancelled).toBe(true);
  });
});

describe("a tool call whose upstream dies under it", () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn();
  });

  /** `cut` dies after its headers; `slow` answers when `release` is called. */
  async function upstream() {
    const calls: string[] = [];
    let release = (): void => {};
    const released = new Promise<void>((r) => (release = r));
    const listener: RequestListener = (req, res) => {
      if (req.method !== "POST") return void res.writeHead(405).end();
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c.toString()));
      req.on("end", () => {
        const msg = JSON.parse(raw) as {
          id?: number;
          method: string;
          params?: { name?: string; protocolVersion?: string };
        };
        if (msg.id === undefined) return void res.writeHead(202).end();
        res.writeHead(200, SSE);
        const answer = (result: unknown) =>
          res.end(
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`,
          );
        if (msg.method === "initialize") {
          return answer({
            protocolVersion: msg.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "stub", version: "0" },
          });
        }
        const name = msg.params?.name ?? "";
        calls.push(name);
        res.write(": working\n\n");
        if (name === "cut") setTimeout(() => req.socket.destroy(), 20);
        else void released.then(() => answer({ content: [] }));
      });
    };
    const server = createServer(listener);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    cleanups.push(() => {
      server.closeAllConnections();
      return new Promise((r) => server.close(r));
    });
    return { url: `http://127.0.0.1:${port}/mcp`, calls, release };
  }

  it.each(["supplementary-image", "local-tunnel"] as const)(
    "fails at once on %s, is sent once, and costs a peer nothing",
    async (kind) => {
      const stub = await upstream();
      const adapter = new HttpServerAdapter({
        slug: "stub",
        kind,
        endpoint: () => Promise.resolve({ url: stub.url, headers: {} }),
        timeoutMs: 60_000,
      });
      cleanups.unshift(() => adapter.close());

      const slow = adapter.callTool("slow", {});
      // Neither "timed out" nor "the machine is off": the call may have run.
      await expect(adapter.callTool("cut", {})).rejects.toThrow(
        /went away before answering.*unknown/,
      );
      expect(stub.calls.filter((c) => c === "cut")).toHaveLength(1);

      stub.release();
      await expect(slow).resolves.toMatchObject({ content: [] });
    },
    10_000,
  );
});
