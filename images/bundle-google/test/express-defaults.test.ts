/**
 * What this image does not take from Express: an undefined body, and a log line
 * that carries the raw request body, which here is a tool call's arguments.
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import express from "express";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { defaultBody, stripError } from "../src/express-defaults.js";

const CANARY = "sk-live-CANARY-2c70be-DO-NOT-LOG";
let server: Server;
let url: string;

beforeAll(async () => {
  const app = express();
  // Express logs an unhandled error in every environment but "test".
  app.set("env", "production");
  app.use(express.json(), defaultBody());
  app.post("/probe", (req, res) => {
    res.json({ body: req.body });
  });
  app.use(stripError());
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/probe`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

it("gives a route `{}` when there is no body", async () => {
  expect(await (await fetch(url, { method: "POST" })).json()).toEqual({ body: {} });
});

it("answers a malformed body 400 and never logs the body", async () => {
  const errs = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: `{"value":"${CANARY}","padding":"${"x".repeat(80)}",}`,
    });
    expect(res.status).toBe(400);
    // Express logs on a later turn than it answers.
    await vi.waitFor(() => expect(errs).toHaveBeenCalledOnce());
    const logged = inspect(errs.mock.calls[0], { depth: null, showHidden: true });
    expect(logged).toContain("SyntaxError");
    expect(logged).not.toContain(CANARY);
  } finally {
    errs.mockRestore();
  }
});
