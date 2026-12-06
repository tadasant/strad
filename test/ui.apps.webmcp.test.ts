import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  APP_TOOL_LIMITS,
  APP_TOOLS_JS,
  renderAppHost,
} from "../src/ui/apps.ts";

/**
 * The host page's WebMCP bridge (APP_TOOLS_JS in src/ui/apps.ts): an MCP App
 * that declares the `tools` capability has its tools listed over the MCP Apps
 * wire and registered on the TOP page's `document.modelContext`, and a WebMCP
 * call becomes a `tools/call` into the frame.
 *
 * Two levels. The bridge on its own, in `node:vm`, against a scripted app; and
 * the host page's whole inline script, rendered by `renderAppHost`, against a
 * stub browser whose frame is a scripted app — so the wiring into the
 * message handler is the one the page ships, not a copy.
 */

/** JSON round trip, so objects made in the vm compare as plain data. */
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle(n = 10) {
  for (let i = 0; i < n; i++) await tick();
}

/** A WebMCP `document.modelContext` stub: the current, signal-based API. */
function fakeModelContext() {
  const tools = new Map<
    string,
    {
      name: string;
      title?: string;
      description: string;
      inputSchema: unknown;
      annotations: Record<string, unknown>;
      execute: (input: unknown) => Promise<unknown>;
    }
  >();
  return {
    tools,
    registerTool(
      def: Parameters<typeof tools.set>[1],
      opts?: { signal?: AbortSignal },
    ) {
      if (tools.has(def.name)) return Promise.reject(new Error("duplicate"));
      tools.set(def.name, def);
      return new Promise<void>((resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => {
          tools.delete(def.name);
          reject(opts.signal!.reason);
        });
        resolve();
      });
    },
  };
}

type Msg = {
  jsonrpc: string;
  id?: unknown;
  method?: string;
  params?: Record<string, unknown>;
};

/** Runs APP_TOOLS_JS in a fresh context and returns its functions. */
function loadBridge() {
  return vm.runInNewContext(
    `${APP_TOOLS_JS}; ({ createAppTools, appToolDescriptor, appToolOutput })`,
    { setTimeout, clearTimeout, AbortController },
  ) as {
    createAppTools: (
      post: (m: Msg) => void,
      mc: unknown,
    ) => {
      initialize(p: unknown): void;
      initialized(): Promise<void>;
      listChanged(): Promise<void>;
      response(m: unknown): boolean;
      close(): void;
      registeredNames(): string[];
    };
    appToolDescriptor: (t: unknown) => unknown;
    appToolOutput: (r: unknown) => unknown;
  };
}

/**
 * A scripted app: answers `tools/list` from `tools` (paged by `pageSize`) and
 * `tools/call` with `onCall`. Replies go through `deliver`, asynchronously,
 * the way postMessage does.
 */
function scriptedApp(opts: {
  tools: () => unknown[];
  onCall?: (name: string, args: unknown) => unknown;
  pageSize?: number;
  silent?: boolean;
}) {
  const seen: Msg[] = [];
  let deliver: (m: unknown) => void = () => {};
  const post = (m: Msg) => {
    seen.push(plain(m));
    if (opts.silent) return;
    const id = m.id;
    if (m.method === "tools/list") {
      const all = opts.tools();
      const size = opts.pageSize ?? all.length;
      const at = Number((m.params as { cursor?: string })?.cursor ?? 0);
      const page = all.slice(at, at + size);
      const next = at + size < all.length ? String(at + size) : undefined;
      setTimeout(() =>
        deliver({
          jsonrpc: "2.0",
          id,
          result: { tools: page, ...(next ? { nextCursor: next } : {}) },
        }),
      );
    }
    if (m.method === "tools/call") {
      const p = m.params as { name: string; arguments: unknown };
      setTimeout(() =>
        deliver({
          jsonrpc: "2.0",
          id,
          result: opts.onCall?.(p.name, p.arguments) ?? { content: [] },
        }),
      );
    }
  };
  return {
    seen,
    post,
    connect(fn: (m: unknown) => void) {
      deliver = fn;
    },
  };
}

const knob = {
  name: "set_value",
  title: "Set the value",
  description: "Sets the value.",
  inputSchema: {
    type: "object",
    properties: { value: { type: "number" } },
    required: ["value"],
  },
  annotations: { readOnlyHint: false, destructiveHint: true },
};
const reader = {
  name: "get_state",
  description: "Reads the state.",
  annotations: { readOnlyHint: true },
};

describe("APP_TOOLS_JS on its own", () => {
  it("does nothing without a modelContext — not even the tools/list", async () => {
    const { createAppTools } = loadBridge();
    const app = scriptedApp({ tools: () => [knob] });
    const bridge = createAppTools(app.post, undefined);
    app.connect((m) => bridge.response(m));
    bridge.initialize({ appCapabilities: { tools: {} } });
    await bridge.initialized();
    expect(app.seen).toEqual([]);
  });

  it("does nothing for an app that declares no tools capability", async () => {
    const { createAppTools } = loadBridge();
    const mc = fakeModelContext();
    const app = scriptedApp({ tools: () => [knob] });
    const bridge = createAppTools(app.post, mc);
    app.connect((m) => bridge.response(m));
    bridge.initialize({ appCapabilities: {} });
    await bridge.initialized();
    await bridge.listChanged();
    expect(app.seen).toEqual([]);
    expect(mc.tools.size).toBe(0);
  });

  it("lists the app's tools and registers each one, with its schema and readOnlyHint", async () => {
    const { createAppTools } = loadBridge();
    const mc = fakeModelContext();
    const app = scriptedApp({ tools: () => [knob, reader] });
    const bridge = createAppTools(app.post, mc);
    app.connect((m) => bridge.response(m));
    bridge.initialize({ appCapabilities: { tools: { listChanged: true } } });
    await bridge.initialized();
    expect(app.seen.map((m) => m.method)).toEqual(["tools/list"]);
    expect(app.seen[0]!.id).toBe("strad-host-1");
    expect([...mc.tools.keys()]).toEqual(["set_value", "get_state"]);
    const set = mc.tools.get("set_value")!;
    expect(plain(set.inputSchema)).toEqual(knob.inputSchema);
    expect(set.title).toBe("Set the value");
    expect(plain(set.annotations)).toEqual({
      readOnlyHint: false,
      consequentialHint: true,
      untrustedContentHint: true,
    });
    const get = mc.tools.get("get_state")!;
    // An absent schema is the empty object schema.
    expect(plain(get.inputSchema)).toEqual({ type: "object", properties: {} });
    expect(get.annotations.readOnlyHint).toBe(true);
    expect(get.annotations.consequentialHint).toBe(false);
  });

  it("runs a WebMCP call as tools/call in the app and hands back its result", async () => {
    const { createAppTools } = loadBridge();
    const mc = fakeModelContext();
    const calls: unknown[] = [];
    const app = scriptedApp({
      tools: () => [knob, reader],
      onCall: (name, args) => {
        calls.push(plain({ name, args }));
        if (name === "get_state")
          return {
            content: [{ type: "text", text: "value is 7" }],
            structuredContent: { value: 7 },
          };
        return { content: [{ type: "text", text: "set" }] };
      },
    });
    const bridge = createAppTools(app.post, mc);
    app.connect((m) => bridge.response(m));
    bridge.initialize({ appCapabilities: { tools: {} } });
    await bridge.initialized();
    // structuredContent when there is one…
    expect(plain(await mc.tools.get("get_state")!.execute({}))).toEqual({
      value: 7,
    });
    // …else the text. A legacy JSON-string input is parsed.
    expect(await mc.tools.get("set_value")!.execute('{"value":3}')).toBe("set");
    expect(calls).toEqual([
      { name: "get_state", args: {} },
      { name: "set_value", args: { value: 3 } },
    ]);
  });

  it("resolves an isError result with its content, and throws the message for a JSON-RPC error", async () => {
    const { createAppTools } = loadBridge();
    const mc = fakeModelContext();
    const app = scriptedApp({
      tools: () => [knob],
      onCall: () => ({
        isError: true,
        content: [{ type: "text", text: "value out of range" }],
      }),
    });
    const bridge = createAppTools(app.post, mc);
    app.connect((m) => bridge.response(m));
    bridge.initialize({ appCapabilities: { tools: {} } });
    await bridge.initialized();
    // WebMCP turns a rejection into a bare "tool rejected", so the reason is
    // resolved, where the agent can read it.
    expect(
      plain(await mc.tools.get("set_value")!.execute({ value: -1 })),
    ).toEqual({
      isError: true,
      content: [{ type: "text", text: "value out of range" }],
    });

    const pending = mc.tools.get("set_value")!.execute({ value: 1 });
    // A second reply to an id already answered is not the host's any more.
    const last = app.seen.at(-1)!;
    expect(
      bridge.response({
        jsonrpc: "2.0",
        id: last.id,
        error: { code: -32000, message: "nope" },
      }),
    ).toBe(true);
    await expect(pending).rejects.toThrow("nope");
    await settle();
    expect(bridge.response({ jsonrpc: "2.0", id: last.id, result: {} })).toBe(
      false,
    );
    // An id the host never issued is not the host's either.
    expect(
      bridge.response({ jsonrpc: "2.0", id: "strad-host-999", result: {} }),
    ).toBe(false);
  });

  it("times a call out when the app does not answer", async () => {
    const { createAppTools } = vm.runInNewContext(
      `${APP_TOOLS_JS.replace(
        /"callTimeoutMs":\d+/,
        '"callTimeoutMs":20',
      ).replace(
        /"listTimeoutMs":\d+/,
        '"listTimeoutMs":20',
      )}; ({ createAppTools })`,
      { setTimeout, clearTimeout, AbortController },
    ) as ReturnType<typeof loadBridge>;
    const mc = fakeModelContext();
    let answer = true;
    const seen: Msg[] = [];
    let bridge: ReturnType<typeof createAppTools> | null = null;
    const post = (m: Msg) => {
      seen.push(m);
      if (answer)
        setTimeout(() =>
          bridge!.response({
            jsonrpc: "2.0",
            id: m.id,
            result: { tools: [knob] },
          }),
        );
    };
    bridge = createAppTools(post, mc);
    bridge.initialize({ appCapabilities: { tools: {} } });
    await bridge.initialized();
    answer = false;
    await expect(
      mc.tools.get("set_value")!.execute({ value: 1 }),
    ).rejects.toThrow("did not answer tools/call within 0.02s");
  });

  it("re-lists on list_changed and replaces the registrations", async () => {
    const { createAppTools } = loadBridge();
    const mc = fakeModelContext();
    let current: unknown[] = [knob, reader];
    const app = scriptedApp({ tools: () => current });
    const bridge = createAppTools(app.post, mc);
    app.connect((m) => bridge.response(m));
    bridge.initialize({ appCapabilities: { tools: { listChanged: true } } });
    await bridge.initialized();
    expect([...mc.tools.keys()]).toEqual(["set_value", "get_state"]);
    current = [reader];
    await bridge.listChanged();
    await settle();
    expect([...mc.tools.keys()]).toEqual(["get_state"]);
    expect(bridge.registeredNames()).toEqual(["get_state"]);
  });

  it("coalesces a burst of list_changed into one more listing", async () => {
    const { createAppTools } = loadBridge();
    const mc = fakeModelContext();
    const app = scriptedApp({ tools: () => [knob] });
    const bridge = createAppTools(app.post, mc);
    app.connect((m) => bridge.response(m));
    bridge.initialize({ appCapabilities: { tools: {} } });
    const first = bridge.initialized();
    for (let i = 0; i < 20; i++) void bridge.listChanged();
    await first;
    await settle();
    expect(app.seen.filter((m) => m.method === "tools/list")).toHaveLength(2);
    expect([...mc.tools.keys()]).toEqual(["set_value"]);
  });

  it("follows the cursor, and caps the count", async () => {
    const { createAppTools } = loadBridge();
    const mc = fakeModelContext();
    const many = Array.from({ length: 80 }, (_, i) => ({
      name: `t${i}`,
      description: `tool ${i}`,
    }));
    const app = scriptedApp({ tools: () => many, pageSize: 30 });
    const bridge = createAppTools(app.post, mc);
    app.connect((m) => bridge.response(m));
    bridge.initialize({ appCapabilities: { tools: {} } });
    await bridge.initialized();
    expect(mc.tools.size).toBe(APP_TOOL_LIMITS.maxTools);
    expect(app.seen.map((m) => plain(m.params))).toEqual([
      {},
      { cursor: "30" },
    ]);
  });

  it("unregisters everything and fails calls once closed", async () => {
    const { createAppTools } = loadBridge();
    const mc = fakeModelContext();
    const app = scriptedApp({ tools: () => [knob, reader] });
    const bridge = createAppTools(app.post, mc);
    app.connect((m) => bridge.response(m));
    bridge.initialize({ appCapabilities: { tools: {} } });
    await bridge.initialized();
    const execute = mc.tools.get("set_value")!.execute;
    bridge.close();
    expect(mc.tools.size).toBe(0);
    await expect(execute({ value: 1 })).rejects.toThrow("closed");
    await bridge.listChanged();
    expect(app.seen.filter((m) => m.method === "tools/list")).toHaveLength(1);
  });

  it("unregisters through the older APIs too", async () => {
    const { createAppTools } = loadBridge();
    const handles: string[] = [];
    const byName: string[] = [];
    const mc = {
      registerTool: (def: { name: string }) => ({
        unregister: () => handles.push(def.name),
      }),
      unregisterTool: (name: string) => byName.push(name),
    };
    const app = scriptedApp({ tools: () => [knob] });
    const bridge = createAppTools(app.post, mc);
    app.connect((m) => bridge.response(m));
    bridge.initialize({ appCapabilities: { tools: {} } });
    await bridge.initialized();
    bridge.close();
    expect(handles).toEqual(["set_value"]);
    expect(byName).toEqual(["set_value"]);
  });
});

describe("APP_TOOLS_JS under an untrusted or unlucky app", () => {
  /** A bridge whose app answers tools/list only when `answer()` says so. */
  function manual(mc: unknown) {
    const { createAppTools } = loadBridge();
    const seen: Msg[] = [];
    const bridge = createAppTools((m) => seen.push(plain(m)), mc);
    const reply = (m: Msg, result: unknown) =>
      bridge.response({ jsonrpc: "2.0", id: m.id, result });
    return { bridge, seen, reply };
  }

  it("registers nothing when the frame closes while a listing is in flight", async () => {
    const mc = fakeModelContext();
    const { bridge, seen, reply } = manual(mc);
    bridge.initialize({ appCapabilities: { tools: {} } });
    const listing = bridge.initialized();
    bridge.close();
    // A late reply finds nothing pending.
    expect(reply(seen[0]!, { tools: [knob] })).toBe(false);
    await listing;
    expect(mc.tools.size).toBe(0);
  });

  it("registers the NEWER list when the app changes it mid-listing", async () => {
    const mc = fakeModelContext();
    const { bridge, seen, reply } = manual(mc);
    bridge.initialize({ appCapabilities: { tools: { listChanged: true } } });
    const listing = bridge.initialized();
    void bridge.listChanged();
    reply(seen[0]!, { tools: [knob] });
    // The stale answer is dropped; the second listing is the one registered.
    await new Promise((r) => setTimeout(r, APP_TOOL_LIMITS.minRelistMs + 50));
    expect(seen.filter((m) => m.method === "tools/list")).toHaveLength(2);
    expect(mc.tools.size).toBe(0);
    reply(seen[1]!, { tools: [reader] });
    await listing;
    expect([...mc.tools.keys()]).toEqual(["get_state"]);
  });

  it("keeps the registered tools when a re-list fails", async () => {
    const mc = fakeModelContext();
    const { bridge, seen, reply } = manual(mc);
    bridge.initialize({ appCapabilities: { tools: {} } });
    const first = bridge.initialized();
    reply(seen[0]!, { tools: [knob] });
    await first;
    const again = bridge.listChanged();
    bridge.response({
      jsonrpc: "2.0",
      id: seen[1]!.id,
      error: { code: -32603, message: "busy" },
    });
    await again;
    const bad = bridge.listChanged();
    reply(seen[2]!, { tools: "not a list" });
    await bad;
    expect([...mc.tools.keys()]).toEqual(["set_value"]);
  });

  it("stops at maxPages, and ignores a cursor that is not a short string", async () => {
    const mc = fakeModelContext();
    const { bridge, seen, reply } = manual(mc);
    bridge.initialize({ appCapabilities: { tools: {} } });
    const listing = bridge.initialized();
    for (let page = 0; page < APP_TOOL_LIMITS.maxPages; page++) {
      await settle();
      reply(seen[page]!, {
        tools: [{ name: `p${page}`, description: "x" }],
        nextCursor: `c${page}`,
      });
    }
    await listing;
    expect(seen).toHaveLength(APP_TOOL_LIMITS.maxPages);
    expect(mc.tools.size).toBe(APP_TOOL_LIMITS.maxPages);

    const other = manual(fakeModelContext());
    other.bridge.initialize({ appCapabilities: { tools: {} } });
    const one = other.bridge.initialized();
    other.reply(other.seen[0]!, {
      tools: [knob],
      nextCursor: "x".repeat(1025),
    });
    await one;
    const two = other.bridge.listChanged();
    other.reply(other.seen[1]!, { tools: [knob], nextCursor: 7 });
    await two;
    expect(other.seen.map((m) => plain(m.params))).toEqual([{}, {}]);
  });

  it("reads at most maxRawPerPage entries of one reply, valid or not", async () => {
    const mc = fakeModelContext();
    const { bridge, seen, reply } = manual(mc);
    bridge.initialize({ appCapabilities: { tools: {} } });
    const listing = bridge.initialized();
    const junk = Array.from({ length: APP_TOOL_LIMITS.maxRawPerPage }, () => ({
      name: "bad name",
    }));
    reply(seen[0]!, { tools: [...junk, knob] });
    await listing;
    expect(mc.tools.size).toBe(0);
  });

  it("forgets a tool the browser refuses to register", async () => {
    const mc = fakeModelContext();
    const real = mc.registerTool.bind(mc);
    mc.registerTool = ((
      def: { name: string },
      opts?: { signal?: AbortSignal },
    ) =>
      def.name === "get_state"
        ? Promise.reject(new Error("NotAllowedError"))
        : real(def as never, opts)) as typeof mc.registerTool;
    const { bridge, seen, reply } = manual(mc);
    bridge.initialize({ appCapabilities: { tools: {} } });
    const listing = bridge.initialized();
    reply(seen[0]!, { tools: [knob, reader] });
    await listing;
    await settle();
    expect(bridge.registeredNames()).toEqual(["set_value"]);
  });

  it("cancels the call in the app when the agent aborts it", async () => {
    const mc = fakeModelContext();
    const { bridge, seen, reply } = manual(mc);
    bridge.initialize({ appCapabilities: { tools: {} } });
    const listing = bridge.initialized();
    reply(seen[0]!, { tools: [knob] });
    await listing;
    const ac = new AbortController();
    const run = (
      mc.tools.get("set_value")!.execute as (
        i: unknown,
        o: { signal: AbortSignal },
      ) => Promise<unknown>
    )({ value: 1 }, { signal: ac.signal });
    const call = seen.at(-1)!;
    ac.abort();
    await expect(run).rejects.toThrow("cancelled");
    expect(seen.at(-1)).toEqual({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: call.id, reason: "cancelled by the agent" },
    });
    // The app's late answer is no longer the host's.
    expect(reply(call, { content: [] })).toBe(false);
  });

  it("refuses input that is not a JSON object rather than running with none", async () => {
    const mc = fakeModelContext();
    const { bridge, seen, reply } = manual(mc);
    bridge.initialize({ appCapabilities: { tools: {} } });
    const listing = bridge.initialized();
    reply(seen[0]!, { tools: [knob] });
    await listing;
    const execute = mc.tools.get("set_value")!.execute;
    await expect(execute("{not json")).rejects.toThrow("not valid JSON");
    await expect(execute([1])).rejects.toThrow("JSON object");
    expect(seen.filter((m) => m.method === "tools/call")).toHaveLength(0);
  });

  it("lists nothing before initialized, and only the first ui/initialize decides", async () => {
    const mc = fakeModelContext();
    const { bridge, seen } = manual(mc);
    bridge.initialize({ appCapabilities: { tools: {} } });
    await bridge.listChanged();
    expect(seen).toHaveLength(0);
    const other = manual(fakeModelContext());
    other.bridge.initialize({ appCapabilities: {} });
    other.bridge.initialize({ appCapabilities: { tools: {} } });
    await other.bridge.initialized();
    expect(other.seen).toHaveLength(0);
  });
});

describe("appToolDescriptor treats the app's list as untrusted", () => {
  const { appToolDescriptor } = loadBridge();
  const d = (t: unknown) => plain(appToolDescriptor(t));

  it("refuses a name WebMCP would refuse", () => {
    expect(d({ name: "bad name", description: "x" })).toBe(null);
    expect(d({ name: "a".repeat(129), description: "x" })).toBe(null);
    expect(d(null)).toBe(null);
    expect(d("ok")).toBe(null);
  });

  it("falls back to the title, then the name, for a missing description", () => {
    expect(d({ name: "ok", title: "Ok", description: "  " })).toMatchObject({
      description: "Ok",
    });
    expect(d({ name: "ok" })).toMatchObject({ description: "ok" });
  });

  it("refuses a schema that is not an object, or is too large", () => {
    expect(d({ name: "ok", description: "x", inputSchema: [] })).toBe(null);
    expect(d({ name: "ok", description: "x", inputSchema: "{}" })).toBe(null);
    const big = {
      type: "object",
      properties: {
        a: { description: "x".repeat(APP_TOOL_LIMITS.maxSchemaChars) },
      },
    };
    expect(d({ name: "ok", description: "x", inputSchema: big })).toBe(null);
  });

  it("forces type: object, truncates long text, and carries only readOnlyHint and destructiveHint", () => {
    expect(
      d({
        name: "ok",
        title: "T".repeat(500),
        description: "D".repeat(5000),
        inputSchema: { type: "array", properties: {} },
        annotations: { readOnlyHint: "yes", destructiveHint: true },
      }),
    ).toEqual({
      name: "ok",
      title: "T".repeat(APP_TOOL_LIMITS.maxTitleChars),
      description: "D".repeat(APP_TOOL_LIMITS.maxDescriptionChars),
      inputSchema: { type: "object", properties: {} },
      readOnly: false,
      destructive: true,
    });
  });
});

describe("appToolOutput", () => {
  const { appToolOutput } = loadBridge();
  it("prefers structuredContent, then all-text content as text, then the content array", () => {
    expect(
      plain(appToolOutput({ content: [], structuredContent: { a: 1 } })),
    ).toEqual({ a: 1 });
    expect(
      appToolOutput({
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      }),
    ).toBe("a\nb");
    // Any other block keeps the whole array, so nothing is dropped.
    const mixed = [
      { type: "text", text: "a" },
      { type: "image", data: "", mimeType: "image/png" },
    ];
    expect(plain(appToolOutput({ content: mixed }))).toEqual({
      content: mixed,
    });
    expect(plain(appToolOutput({ content: [] }))).toEqual({ content: [] });
  });
  it("refuses no result, and a result over the size cap", () => {
    expect(() => appToolOutput(undefined)).toThrow("no result");
    expect(() =>
      appToolOutput({
        content: [
          {
            type: "text",
            text: "x".repeat(APP_TOOL_LIMITS.maxResultChars + 1),
          },
        ],
      }),
    ).toThrow("too large");
  });
});

/**
 * The host page's whole inline script, against a stub browser whose frame is
 * `app`. Returns the stub's modelContext and the frame's view of the wire.
 */
function runHostWithWebMcp(opts: {
  modelContext?: unknown;
  navigatorModelContext?: unknown;
  appCapabilities: unknown;
  tools: unknown[];
  onCall?: (name: string, args: unknown) => unknown;
}) {
  const html = renderAppHost({
    slug: "demo",
    title: "Demo",
    uri: "ui://demo/page",
  });
  const script =
    [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map((m) => m[1]!)
      .find((s) => s.includes("const slug =")) ?? "";
  const listeners: Record<string, (e: unknown) => void> = {};
  const frameListeners: Record<string, () => void> = {};
  const fromHost: Msg[] = [];
  // eslint-disable-next-line prefer-const
  let contentWindow: { postMessage(m: Msg): void };
  const toHost = (data: unknown) =>
    listeners.message?.({ source: contentWindow, data });
  contentWindow = {
    postMessage(m: Msg) {
      fromHost.push(plain(m));
      if (m.method === "tools/list")
        setTimeout(() =>
          toHost({ jsonrpc: "2.0", id: m.id, result: { tools: opts.tools } }),
        );
      if (m.method === "tools/call") {
        const p = m.params as { name: string; arguments: unknown };
        setTimeout(() =>
          toHost({
            jsonrpc: "2.0",
            id: m.id,
            result: opts.onCall?.(p.name, plain(p.arguments)),
          }),
        );
      }
    },
  };
  const frame: Record<string, unknown> = {
    contentWindow,
    setAttribute() {},
    addEventListener(t: string, f: () => void) {
      frameListeners[t] = f;
    },
    remove() {},
    focus() {},
  };
  vm.runInNewContext(script, {
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    AbortController,
    matchMedia: () => ({ matches: false }),
    location: { pathname: "/apps/demo", search: "", hash: "", href: "" },
    navigator: { modelContext: opts.navigatorModelContext },
    document: {
      modelContext: opts.modelContext,
      createElement: () =>
        frameListeners.load ? { style: {}, textContent: "" } : frame,
      body: { appendChild() {} },
    },
    window: {
      addEventListener: (t: string, f: (e: unknown) => void) => {
        listeners[t] = f;
      },
    },
    history: { state: null, replaceState() {}, pushState() {} },
  });
  return {
    fromHost,
    /** The app's opening handshake, as the spec has it. */
    async handshake() {
      toHost({
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
        params: { appCapabilities: opts.appCapabilities },
      });
      await settle();
      toHost({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
      await settle();
    },
    notify(method: string) {
      toHost({ jsonrpc: "2.0", method });
    },
    raw(data: unknown) {
      toHost(data);
    },
    /** The frame loading a second document. */
    reload() {
      frameListeners.load?.();
      frameListeners.load?.();
    },
  };
}

describe("the host page's WebMCP wiring", () => {
  it("registers the app's tools on document.modelContext and runs a call in the frame", async () => {
    const mc = fakeModelContext();
    const host = runHostWithWebMcp({
      modelContext: mc,
      appCapabilities: { tools: { listChanged: true } },
      tools: [knob],
      onCall: (_name, args) => ({
        content: [{ type: "text", text: "ok" }],
        structuredContent: { echoed: args },
      }),
    });
    await host.handshake();
    expect([...mc.tools.keys()]).toEqual(["set_value"]);
    const out = await mc.tools.get("set_value")!.execute({ value: 5 });
    expect(plain(out)).toEqual({ echoed: { value: 5 } });
    const call = host.fromHost.find((m) => m.method === "tools/call")!;
    expect(call.params).toEqual({
      name: "set_value",
      arguments: { value: 5 },
    });
  });

  it("denies the frame its own WebMCP registrations", () => {
    const html = renderAppHost({
      slug: "demo",
      title: "Demo",
      uri: "ui://demo/page",
    });
    expect(html).toContain(`frame.setAttribute("allow", "tools 'none'")`);
  });

  it("drops a reply whose id the host never issued, and answers it nothing", async () => {
    const mc = fakeModelContext();
    const host = runHostWithWebMcp({
      modelContext: mc,
      appCapabilities: { tools: {} },
      tools: [knob],
    });
    await host.handshake();
    const before = host.fromHost.length;
    host.raw({ jsonrpc: "2.0", id: 7, result: {} });
    host.raw({ jsonrpc: "2.0", id: "strad-host-99", result: {} });
    await settle();
    expect(host.fromHost.length).toBe(before);
  });

  it("falls back to navigator.modelContext", async () => {
    const mc = fakeModelContext();
    const host = runHostWithWebMcp({
      navigatorModelContext: mc,
      appCapabilities: { tools: {} },
      tools: [reader],
    });
    await host.handshake();
    expect([...mc.tools.keys()]).toEqual(["get_state"]);
  });

  it("sends the app nothing new when the browser has no WebMCP", async () => {
    const host = runHostWithWebMcp({
      appCapabilities: { tools: {} },
      tools: [knob],
    });
    await host.handshake();
    expect(host.fromHost.map((m) => m.method ?? "reply")).toEqual(["reply"]);
  });

  it("re-registers on list_changed, and unregisters when the frame loads again", async () => {
    const mc = fakeModelContext();
    const tools: unknown[] = [knob, reader];
    const host = runHostWithWebMcp({
      modelContext: mc,
      appCapabilities: { tools: { listChanged: true } },
      tools,
    });
    await host.handshake();
    expect(mc.tools.size).toBe(2);
    tools.splice(0, 1);
    host.notify("notifications/tools/list_changed");
    await settle();
    expect([...mc.tools.keys()]).toEqual(["get_state"]);
    host.reload();
    expect(mc.tools.size).toBe(0);
  });
});
