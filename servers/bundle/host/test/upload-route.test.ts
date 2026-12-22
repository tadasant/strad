/**
 * The streamed upload route: a refusal has to reach the caller, whatever is
 * left of the body it refused, and a mount is handed the headers before any of
 * it is read.
 */
import express from "express";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { serveUpload, type UploadOutcome, type UploadRequest } from "../src/upload-route.js";

const open: Server[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.closeAllConnections(), s.close();
});

async function serve(receive: (r: UploadRequest) => Promise<UploadOutcome>): Promise<string> {
  const app = express();
  app.post("/up", (req, res) => void serveUpload("gmail", receive, req, res));
  const server = app.listen(0);
  open.push(server);
  await new Promise((resolve) => server.once("listening", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/up`;
}

const post = (url: string, body: BodyInit) =>
  fetch(url, { method: "POST", body, duplex: "half" } as RequestInit);

it("hands over the declared length and the whole body", async () => {
  const url = await serve(async ({ contentLength, body }) => {
    let bytes = 0;
    for await (const chunk of body) bytes += chunk.byteLength;
    return { status: 200, body: { contentLength, bytes } };
  });
  const res = await post(url, Buffer.alloc(3_000_000, 1));
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(await res.json()).toEqual({ contentLength: 3_000_000, bytes: 3_000_000 });
});

it("delivers a refusal made before a multi-megabyte body was read", async () => {
  const url = await serve(async () => ({ status: 413, body: { error: "too big" } }));
  const res = await post(url, Buffer.alloc(30_000_000, 1));
  expect(res.status).toBe(413);
  expect(await res.json()).toEqual({ error: "too big" });
});

it("delivers a refusal made part-way through the body", async () => {
  const url = await serve(async ({ body }) => {
    for await (const _ of body) return { status: 503, body: { error: "full" } };
    return { status: 200, body: {} };
  });
  const res = await post(url, Buffer.alloc(10_000_000, 1));
  expect(res.status).toBe(503);
  expect(await res.json()).toEqual({ error: "full" });
});

it("turns a caller that hangs up into an error the mount sees", async () => {
  let failed!: (e: unknown) => void;
  const failure = new Promise((resolve) => (failed = resolve));
  const url = await serve(async ({ body }) => {
    try {
      for await (const _ of body);
    } catch (err) {
      failed(err);
    }
    return { status: 400, body: {} };
  });
  const req = request(url, { method: "POST", headers: { "content-length": 1000 } });
  req.on("error", () => {});
  req.write("part");
  setTimeout(() => req.destroy(), 50);
  await expect(failure).resolves.toBeInstanceOf(Error);
});

it("answers a mount that throws with a 500 that repeats nothing", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const url = await serve(async () => {
    throw new Error("detail");
  });
  const res = await post(url, "x");
  expect(res.status).toBe(500);
  expect(await res.text()).not.toContain("detail");
  log.mockRestore();
});
