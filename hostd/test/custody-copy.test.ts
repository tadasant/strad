import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";

import { startDaemon, type RunningDaemon } from "../src/daemon.js";
import { findChrome } from "./chrome.js";
import {
  BROWSER_KEY,
  connect,
  resultJson,
  resultText,
  ScriptedPrompter,
  testConfig,
  tmpState,
} from "./helpers.js";

/**
 * capture_copy: a provider that shows a masked preview and hands out the full
 * key only through its Copy button. Every value here is a fixture.
 */
const CUSTODY_KEY = "custody-key-0123456789abcdef0123456789abcd";
const chrome = findChrome();

const orKey = () => `sk-or-v1-${randomBytes(32).toString("hex")}`;
/** What the owner had on the clipboard before: credential-shaped on purpose. */
const BEFORE = `ghp_${randomBytes(18).toString("hex")}`;

/**
 * A key-created dialog: the masked preview is the only text, and the full key
 * lives in a closure the Copy button reads. `mode` is how the page copies.
 */
function copyPage(mode: string, key: string, other: string): string {
  const copy: Record<string, string> = {
    text: "navigator.clipboard.writeText(k).then(() => done())",
    item: "navigator.clipboard.write([new ClipboardItem({'text/plain': new Blob([k], {type: 'text/plain'})})]).then(() => done())",
    exec: "const t = document.createElement('textarea'); t.value = k; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); done()",
    handler:
      "const h = (e) => { e.clipboardData.setData('text/plain', k); e.preventDefault(); }; document.addEventListener('copy', h); document.execCommand('copy'); document.removeEventListener('copy', h); done()",
    masked: "navigator.clipboard.writeText(preview).then(() => done())",
    twice:
      "navigator.clipboard.writeText(k).then(() => navigator.clipboard.writeText(o)).then(() => done())",
    none: "done()",
    bound: "bound(k).then(() => done())",
    covered: "navigator.clipboard.writeText(k).then(() => done())",
    rerender: "navigator.clipboard.writeText(k).then(() => done())",
    mousedown: "navigator.clipboard.writeText(k).then(() => done())",
    navigate: "bound(k).then(() => { location.href = '/'; })",
  };
  return `<!doctype html><title>Key created</title>
<div role="dialog"><p>Your new key: <span id="preview"></span></p>
<button id="copy">Copy</button><span id="status"></span></div>
${mode === "covered" ? '<div id="overlay" style="position:fixed;inset:0;z-index:9;background:rgba(0,0,0,.01)"></div>' : ""}
<script>(() => {
  const k = ${JSON.stringify(key)};
  const o = ${JSON.stringify(other)};
  const preview = k.slice(0, 12) + '...' + k.slice(-3);
  document.getElementById('preview').textContent = preview;
  const bound = navigator.clipboard.writeText.bind(navigator.clipboard);
  const done = () => { document.getElementById('status').textContent = 'Copied!'; };
  const wire = (b) => b.addEventListener(${JSON.stringify(mode === "mousedown" ? "mousedown" : "click")}, () => { ${copy[mode]} });
  wire(document.getElementById('copy'));
  ${
    mode === "rerender"
      ? // A framework re-rendering the dialog: the button is a new node every 50ms.
        "setInterval(() => { const b = document.createElement('button'); b.id = 'copy'; b.textContent = 'Copy'; wire(b); document.getElementById('copy').replaceWith(b); }, 50);"
      : ""
  }
})()</script>`;
}

/** A raw DevTools connection to the test's page, for what no hostd tool may do: read the clipboard. */
class Cdp {
  private id = 0;
  private readonly waits = new Map<number, (v: unknown) => void>();
  private constructor(private readonly ws: WebSocket) {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as { id?: number; result?: unknown };
      if (msg.id !== undefined) this.waits.get(msg.id)?.(msg.result);
    });
  }
  static async open(url: string): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise((r, j) => ws.once("open", r).once("error", j));
    return new Cdp(ws);
  }
  send<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => this.waits.set(id, r as (v: unknown) => void));
  }
  async evaluate<T>(expression: string): Promise<T> {
    await this.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    try {
      const res = await this.send<{ result: { value: T } }>(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
      );
      return res.result.value;
    } finally {
      await this.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    }
  }
  close(): void {
    this.ws.close();
  }
}

describe.skipIf(!chrome)(
  "capture_copy end to end, against a real Chrome and a fake strad",
  () => {
    let daemon: RunningDaemon;
    let proc: ChildProcess;
    let site: Server;
    let strad: Server;
    let origin: string;
    let cdp: Cdp;
    let stateDir: string;
    const logs: string[] = [];
    /** The key each mode's page was served with, newest last. */
    const keys: string[] = [];
    const deposits: { url: string; value: string }[] = [];

    type C = Awaited<ReturnType<typeof connect>>;
    let custody: C;
    let browser: C;
    const grants: Record<string, string> = {};
    const call = (
      c: C,
      server: string,
      name: string,
      args: Record<string, unknown> = {},
    ) => c.callTool({ name, arguments: { grant_id: grants[server], ...args } });
    let tab = "";

    const clipboard = () =>
      cdp.evaluate<string>("navigator.clipboard.readText()");
    const setClipboard = (v: string) =>
      cdp.evaluate(`navigator.clipboard.writeText(${JSON.stringify(v)})`);
    const open = async (mode: string) => {
      await call(custody, "custody", "release_tab", { tab_id: tab });
      await call(browser, "browser", "navigate_tab", {
        tab_id: tab,
        url: `${origin}/copy/${mode}`,
      });
      return keys.at(-1)!;
    };
    const held = async () =>
      resultJson<{ handles: { handle: string; state: string }[] }>(
        await call(custody, "custody", "list_handles"),
      ).handles.filter((h) => h.state === "held");
    const discardAll = async () => {
      for (const h of await held())
        await call(custody, "custody", "discard_handle", { handle: h.handle });
    };

    beforeAll(async () => {
      site = createServer((req, res) => {
        const m = /^\/copy\/(\w+)$/.exec(req.url ?? "");
        if (m) {
          const k = orKey();
          keys.push(k);
          res.writeHead(200, { "content-type": "text/html" });
          res.end(copyPage(m[1]!, k, orKey()));
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<!doctype html><title>Start</title><p>start</p>");
      });
      await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
      origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;

      strad = createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          deposits.push({
            url: req.url ?? "",
            value: (JSON.parse(body || "{}") as { value: string }).value,
          });
          const [, , , slug, variable] = (req.url ?? "").split("/");
          res.writeHead(201, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              protocol: 1,
              path: `/strad/test/mcp/${slug}/static/${variable}`,
              version: "v1",
            }),
          );
        });
      });
      await new Promise<void>((r) => strad.listen(0, "127.0.0.1", r));
      const stradUrl = `http://127.0.0.1:${(strad.address() as { port: number }).port}`;

      const userDataDir = mkdtempSync(join(tmpdir(), "hostd-chrome-"));
      proc = spawn(
        chrome!,
        [
          "--headless=new",
          "--no-sandbox",
          "--disable-gpu",
          "--remote-debugging-port=0",
          `--user-data-dir=${userDataDir}`,
          `${origin}/`,
        ],
        { stdio: "ignore" },
      );
      const port = join(userDataDir, "DevToolsActivePort");
      const deadline = Date.now() + 20_000;
      while (!existsSync(port) && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 100));
      const debugPort = readFileSync(port, "utf8").split("\n")[0];

      const base = testConfig({
        browser: { userDataDir },
        consent: { rejectCooldownSeconds: 0 },
        custody: { stradUrl },
      });
      base.capabilities.custody = {
        enabled: true,
        key: CUSTODY_KEY,
        displayName: "custody-test-mbp",
        clientKeys: {},
      };
      stateDir = tmpState();
      daemon = await startDaemon(base, {
        stateDir,
        prompter: new ScriptedPrompter("allowed"),
        ephemeralPorts: true,
        log: (line) => logs.push(line),
      });
      custody = await connect(daemon.mcpPort, "/custody/mcp", CUSTODY_KEY);
      browser = await connect(daemon.mcpPort, "/browser/mcp", BROWSER_KEY);
      for (const [name, c] of [
        ["custody", custody],
        ["browser", browser],
      ] as const) {
        grants[name] = resultJson<{ grant_id: string }>(
          await c.callTool({
            name: "request_control",
            arguments: { purpose: "Custody copy test. Nothing else." },
          }),
        ).grant_id;
      }
      type Target = { id: string; type: string; webSocketDebuggerUrl: string };
      let page: Target | undefined;
      for (let i = 0; i < 50 && !page; i++) {
        const list = (await (
          await fetch(`http://127.0.0.1:${debugPort}/json/list`)
        ).json()) as Target[];
        page = list.find((t) => t.type === "page");
        if (!page) await new Promise((r) => setTimeout(r, 100));
      }
      tab = page!.id;
      cdp = await Cdp.open(page!.webSocketDebuggerUrl);
      await cdp.send("Browser.grantPermissions", {
        origin,
        permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
      });
    }, 40_000);

    afterAll(async () => {
      cdp?.close();
      for (const c of [custody, browser]) await c?.close();
      await daemon?.stop();
      proc?.kill("SIGKILL");
      site?.close();
      strad?.close();
    });

    it("has a page whose only route to the key is its Copy button, and a clipboard the test can read", async () => {
      await open("text");
      await setClipboard(BEFORE);
      expect(await clipboard()).toBe(BEFORE);
    });

    it("captures what the Copy button copies, never returns it, and leaves the clipboard as it was", async () => {
      const key = await open("text");
      await setClipboard(BEFORE);
      const res = await call(custody, "custody", "capture_copy", {
        tab_id: tab,
        copy_selector: "#copy",
        label: "test key",
      });
      expect(res.isError).toBeFalsy();
      expect(JSON.stringify(res)).not.toContain(key);
      const out = resultJson<{
        handle: string;
        shape: Record<string, unknown>;
        clipboard: string;
      }>(res);
      expect(out.shape).toEqual({
        length: 73,
        kind: "token",
        prefix: "sk-or-v1-",
      });
      expect(out.clipboard).toBe("untouched");
      // The key never reached the clipboard; what the owner had is still there.
      expect(await clipboard()).toBe(BEFORE);
      // The page's own flow finished as if it had copied.
      expect(
        await cdp.evaluate<string>(
          "document.getElementById('status').textContent",
        ),
      ).toBe("Copied!");
      // And the trap is gone: the page's clipboard API is the browser's again.
      expect(
        await cdp.evaluate<boolean>(
          "Object.getOwnPropertyNames(window).some((n) => n.startsWith('__stradCopyTrap_')) || /take\\(/.test(String(Clipboard.prototype.writeText))",
        ),
      ).toBe(false);
      // The handle is the full key, not the clipboard's old value.
      const dep = await call(custody, "custody", "deposit", {
        handle: out.handle,
        slug: "openrouter",
        variable: "OPENROUTER_PROVISIONING_KEY",
      });
      expect(dep.isError).toBeFalsy();
      expect(JSON.stringify(dep)).not.toContain(key);
      expect(deposits.at(-1)?.value).toBe(key);
      expect(deposits.some((d) => d.value === BEFORE)).toBe(false);
    });

    for (const mode of ["item", "exec", "handler"]) {
      it(`captures a ${mode} copy the same way`, async () => {
        const key = await open(mode);
        await setClipboard(BEFORE);
        const res = await call(custody, "custody", "capture_copy", {
          tab_id: tab,
          copy_selector: "#copy",
        });
        expect(res.isError, resultText(res)).toBeFalsy();
        expect(JSON.stringify(res)).not.toContain(key);
        const { handle } = resultJson<{ handle: string }>(res);
        await call(custody, "custody", "deposit", {
          handle,
          slug: "openrouter",
          variable: `KEY_${mode.toUpperCase()}`,
        });
        expect(deposits.at(-1)?.value).toBe(key);
        expect(await clipboard()).toBe(BEFORE);
      });
    }

    it("keeps nothing when the page copies nothing, never the clipboard's old value, and clears the clipboard", async () => {
      await open("none");
      await setClipboard(BEFORE);
      const res = await call(custody, "custody", "capture_copy", {
        tab_id: tab,
        copy_selector: "#copy",
        wait_seconds: 2,
      });
      expect(res.isError).toBe(true);
      expect(resultText(res)).toMatch(/copied nothing/);
      expect(resultText(res)).toMatch(/clipboard was cleared/);
      expect(JSON.stringify(res)).not.toContain(BEFORE);
      expect(await held()).toEqual([]);
      expect(await clipboard()).toBe("");
    });

    it("does not leave a key on the clipboard when the page copied past the trap", async () => {
      // This page took its own reference to writeText at load, before any
      // trap: the key reaches the real clipboard and the trap sees nothing.
      const key = await open("bound");
      await setClipboard(BEFORE);
      const res = await call(custody, "custody", "capture_copy", {
        tab_id: tab,
        copy_selector: "#copy",
        wait_seconds: 2,
      });
      expect(res.isError).toBe(true);
      expect(resultText(res)).toMatch(/copied nothing/);
      expect(JSON.stringify(res)).not.toContain(key);
      expect(await held()).toEqual([]);
      expect(await clipboard()).toBe("");
    });

    for (const mode of ["rerender", "mousedown"]) {
      it(`captures from a button the page ${mode === "rerender" ? "re-renders" : "copies from on mousedown"}`, async () => {
        const key = await open(mode);
        const res = await call(custody, "custody", "capture_copy", {
          tab_id: tab,
          copy_selector: "#copy",
          wait_seconds: 3,
        });
        expect(res.isError, resultText(res)).toBeFalsy();
        const { handle } = resultJson<{ handle: string }>(res);
        await call(custody, "custody", "deposit", {
          handle,
          slug: "openrouter",
          variable: `KEY_${mode.toUpperCase()}`,
        });
        expect(deposits.at(-1)?.value).toBe(key);
      });
    }

    it("clears the clipboard when the page copies past the trap and navigates away", async () => {
      const key = await open("navigate");
      await setClipboard(BEFORE);
      const res = await call(custody, "custody", "capture_copy", {
        tab_id: tab,
        copy_selector: "#copy",
        wait_seconds: 3,
      });
      expect(res.isError).toBe(true);
      expect(resultText(res)).toMatch(/navigated/);
      expect(resultText(res)).toMatch(/clipboard was cleared/);
      expect(JSON.stringify(res)).not.toContain(key);
      expect(await held()).toEqual([]);
      expect(await clipboard()).toBe("");
    });

    it("refuses when the click lands on something covering the button, and names what to do", async () => {
      const key = await open("covered");
      await setClipboard(BEFORE);
      const res = await call(custody, "custody", "capture_copy", {
        tab_id: tab,
        copy_selector: "#copy",
        wait_seconds: 2,
      });
      expect(res.isError).toBe(true);
      expect(resultText(res)).toMatch(/did not reach that element/);
      expect(resultText(res)).toMatch(/overlay/);
      expect(
        await cdp.evaluate<boolean>(
          "Object.getOwnPropertyNames(window).some((n) => n.startsWith('__stradCopyTrap_'))",
        ),
      ).toBe(false);
      expect(JSON.stringify(res)).not.toContain(key);
      expect(await held()).toEqual([]);
      expect(await clipboard()).toBe(BEFORE);
    });

    it("refuses a copied masked preview, and two different copies from one click", async () => {
      await open("masked");
      const masked = await call(custody, "custody", "capture_copy", {
        tab_id: tab,
        copy_selector: "#copy",
        wait_seconds: 2,
      });
      expect(masked.isError).toBe(true);
      expect(resultText(masked)).toMatch(/MASKED/);

      const key = await open("twice");
      const twice = await call(custody, "custody", "capture_copy", {
        tab_id: tab,
        copy_selector: "#copy",
        wait_seconds: 2,
      });
      expect(twice.isError).toBe(true);
      expect(resultText(twice)).toMatch(/2 different values/);
      expect(JSON.stringify(twice)).not.toContain(key);
      expect(await held()).toEqual([]);
    });

    it("refuses an element that is not there, without tainting the tab", async () => {
      await open("text");
      const res = await call(custody, "custody", "capture_copy", {
        tab_id: tab,
        copy_selector: "#nope",
      });
      expect(res.isError).toBe(true);
      expect(resultText(res)).toMatch(/No element matches/);
      const tabs = resultJson<{ tabs: { tab_id: string; tainted: boolean }[] }>(
        await call(custody, "custody", "list_tabs"),
      ).tabs;
      expect(tabs.find((t) => t.tab_id === tab)?.tainted).toBe(false);
    });

    it("wrote no captured value to the audit log or the daemon's log", async () => {
      await discardAll();
      const audit = readFileSync(join(stateDir, "audit.jsonl"), "utf8");
      expect(audit).toContain("capture_copy");
      const all = audit + logs.join("\n");
      for (const k of keys) expect(all).not.toContain(k);
      expect(all).not.toContain(BEFORE);
    });

    it("is a custody tool and nothing else's", async () => {
      const names = (await browser.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain("capture_copy");
      const own = (await custody.listTools()).tools.map((t) => t.name);
      expect(own).toContain("capture_copy");
    });
  },
);
