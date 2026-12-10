import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";

import { serveDownload, type DownloadOutcome } from "../src/download-route.js";

/**
 * What a presented download link is answered with. The case that matters most
 * is the last: a file that breaks off part-way must reach the caller as a
 * failed request, never as a short file under a clean 200.
 */

const open: Server[] = [];
afterEach(() => {
  for (const server of open.splice(0)) server.close();
  vi.restoreAllMocks();
});

async function get(download: () => Promise<DownloadOutcome>): Promise<Response> {
  const app = express();
  app.get("/", (_req, res) => void serveDownload("m", download, res));
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  open.push(server);
  return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
}

describe("serveDownload", () => {
  it("streams the file as an attachment that nothing may cache or sniff", async () => {
    const res = await get(async () => ({
      ok: true,
      filename: "Q3 plan é.pdf",
      contentType: "application/pdf",
      contentLength: 5,
      body: new Blob(["bytes"]).stream(),
    }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''Q3%20plan%20%C3%A9.pdf");
    expect(res.headers.get("content-length")).toBe("5");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toBe("bytes");
  });

  it("answers a refusal with the mount's own status and sentence", async () => {
    const res = await get(async () => ({ ok: false, status: 410, error: "used" }));
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: "used" });
  });

  it("answers 502 when the mount throws before a byte is sent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await get(async () => {
      throw new Error("upstream down");
    });
    expect(res.status).toBe(502);
  });

  it("breaks the connection when the body fails part-way, with or without a declared length", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const contentLength of [100, undefined]) {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) controller.error(new Error("cut"));
          else controller.enqueue(new Uint8Array(10));
          sent = true;
        },
      });
      // The break can land before or after the headers reach the client.
      const whole = get(async () => ({ ok: true, filename: "f", contentType: "a/b", contentLength, body })).then((r) =>
        r.arrayBuffer(),
      );
      await expect(whole).rejects.toThrow();
    }
  });
});
