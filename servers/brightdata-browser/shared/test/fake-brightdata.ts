/**
 * A stand-in for BrightData: its browser endpoint, the two API calls that give
 * out a zone's login, and a small shop to browse.
 *
 * The endpoint does what BrightData documents: it takes a WebSocket upgrade with
 * the zone's login as Basic auth, and hands each connection a browser of its own.
 * The browser is a REAL Chromium, so the clicks, frames, dialogs, snapshots and
 * screenshots under test are real too. What it cannot show is anything that is
 * BrightData's alone: its proxies, its limits, its refusals.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chromium } from "playwright-core";

export const USERNAME = "brd-customer-c_test-zone-mcp_browser";
export const PASSWORD = "zonepassword-7f3a";
export const API_KEY = "account-key-19c2";

const listen = (server: http.Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

/** The text of a client's WebSocket frame. Good for one short frame per chunk, which is how Playwright sends. */
function unmasked(chunk: Buffer): string {
  const size = chunk[1]! & 127;
  const start = size === 126 ? 4 : size === 127 ? 10 : 2;
  const key = chunk.subarray(start, start + 4);
  return Buffer.from(chunk.subarray(start + 4).map((byte, i) => byte ^ key[i % 4]!)).toString();
}

/** One Chromium, and the DevTools address it prints when it is up. */
async function launch(root: string, startupTab: boolean): Promise<{ child: ChildProcess; url: URL }> {
  const dir = mkdtempSync(join(root, "profile-"));
  const child = spawn(
    chromium.executablePath(),
    ["--headless", "--no-sandbox", "--site-per-process", "--remote-debugging-port=0", `--user-data-dir=${dir}`, startupTab ? "about:blank" : "--no-startup-window"],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const url = await new Promise<URL>((resolve, reject) => {
    let text = "";
    child.on("error", reject);
    child.on("exit", () => reject(new Error(`Chromium did not start: ${text}`)));
    child.stderr!.on("data", (chunk: Buffer) => {
      text += chunk.toString();
      const found = /DevTools listening on (ws:\S+)/.exec(text);
      if (found) resolve(new URL(found[1]!));
    });
  });
  return { child, url };
}

export async function fakeBrightData() {
  const root = mkdtempSync(join(tmpdir(), "fake-brightdata-"));
  const children = new Set<ChildProcess>();
  const usernames: string[] = [];
  const state = { ignoreCaptcha: false, startupTab: true };
  let newest: URL | undefined;
  const server = http.createServer((_req, res) => res.writeHead(404).end());
  server.on("upgrade", (req, client: net.Socket) => {
    void (async () => {
      const [user = "", pass] = Buffer.from((req.headers.authorization ?? "").replace("Basic ", ""), "base64").toString().split(":");
      if (pass !== PASSWORD || !user.startsWith(USERNAME)) {
        client.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 14\r\n\r\nwrong_password");
        return;
      }
      usernames.push(user);
      const { child, url } = await launch(root, state.startupTab);
      newest = url;
      children.add(child);
      child.on("exit", () => {
        children.delete(child);
        client.destroy();
      });
      const upstream = net.connect(Number(url.port), "127.0.0.1", () => {
        const headers = Object.entries(req.headers)
          .filter(([name]) => name !== "authorization" && name !== "host")
          .map(([name, value]) => `${name}: ${String(value)}`);
        upstream.write([`GET ${url.pathname} HTTP/1.1`, `Host: ${url.host}`, ...headers, "", ""].join("\r\n"));
        // As a BrightData that never answers its own CAPTCHA command.
        client.on("data", (chunk: Buffer) => {
          if (!(state.ignoreCaptcha && unmasked(chunk).includes("Captcha.setAutoSolve"))) upstream.write(chunk);
        });
        upstream.pipe(client);
      });
      // Gone client, gone browser: what BrightData does.
      client.on("close", () => child.kill("SIGKILL"));
      client.on("error", () => child.kill("SIGKILL"));
      upstream.on("error", () => client.destroy());
    })();
  });
  const port = await listen(server);
  return {
    endpoint: `ws://127.0.0.1:${port}`,
    usernames,
    state,
    browsers: () => children.size,
    /** The newest browser gets a blank tab the site did not open: its own startup tab, late. */
    openBlankTab: async () => {
      const res = await fetch(`http://${newest!.host}/json/new?about:blank`, { method: "PUT" });
      if (!res.ok) throw new Error(`Chromium opened no tab: ${res.status}`);
    },
    /** Every browser dies at once, as when BrightData ends a session. */
    kill: () => children.forEach((child) => child.kill("SIGKILL")),
    close: async () => {
      children.forEach((child) => child.kill("SIGKILL"));
      server.close();
      // Chromium's helpers write for a moment after it is gone.
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
    },
  };
}

/** BrightData's account API, as `config.ts` calls it. */
export function fakeApi(options: { zone?: string; status?: number } = {}) {
  const calls: string[] = [];
  const impl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    const auth = new Headers(init?.headers).get("authorization");
    if (options.status) return new Response(`denied ${auth}`, { status: options.status });
    if (auth !== `Bearer ${API_KEY}`) return new Response("no", { status: 401 });
    if (url.pathname === "/status") return Response.json({ status: "active", customer: "c_test" });
    if (url.searchParams.get("zone") !== (options.zone ?? "mcp_browser")) return new Response("zone not found", { status: 422 });
    return Response.json({ passwords: [PASSWORD] });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

/** A shop on 127.0.0.1 with its card form in a frame from `localhost`, another site. */
export async function fakeShop() {
  const received: Record<string, string>[] = [];
  let port = 0;
  const html = (body: string) => `<!doctype html><meta charset=utf-8><title>Test shop</title><body>${body}</body>`;
  const pages: Record<string, () => string> = {
    "/": () =>
      html(`<h1>Shop</h1>
        <a href="/cart">Go to cart</a> <a href="/help" target="_blank">Help</a>
        <button onclick="document.title = confirm('Place this order?') ? 'ordered' : 'not ordered'">Order now</button>
        <button onclick="setTimeout(() => document.getElementById('late').textContent = 'Added', 400)">Add</button><p id="late"></p>`),
    "/help": () => html(`<h1>Help page</h1><button onclick="window.close()">Close help</button>
        <button onclick="window.open('/moved'); window.close()">Move to a new tab</button>
        <button onclick="window.open('/expiring')">Pay in a pop-up</button>
        <input aria-label="One-time code" oninput="if (this.value.length === 2) window.close()">
        <input aria-label="Alerts, then closes" oninput="if (this.value.length === 2) { for (let i = 0; i < 12; i++) alert(i); window.close(); }">
        <input aria-label="Close on Enter" onkeydown="if (event.key === 'Enter') window.close()">`),
    "/expiring": () => html(`<h1>Pay</h1><button disabled>Pay now</button><script>fetch('/expired').then(() => window.close())</script>`),
    "/cart": () =>
      html(`<h1>Checkout</h1>
        <form action="/paid" method="get">
          <label>Full name <input name="name" value="Prefilled Person"></label>
          <label>Country <select name="country"><option>Australia</option><option>New Zealand</option></select></label>
          <label>Card mirror <input id="mirror" name="mirror" oninput="document.getElementById('echo').textContent = this.value.replace(/(.{4})/g, '$1 ')"></label>
          <label>Notes <textarea name="notes"></textarea></label>
          <div style="font:40px monospace" id="echo"></div>
          <button>Pay</button>
        </form>
        <iframe title="Payment" src="http://localhost:${port}/frame" width="600" height="120"></iframe>`),
    "/frame": () => html(`<label>Card number <input name="card" inputmode="numeric" style="font-size:40px"></label>`),
    // Everything a typed value comes back in: names, other elements, the title.
    "/names": () =>
      html(`<form action="/names">
        <label><input type="checkbox"> Use code <input name="cvv" oninput="for (const el of document.querySelectorAll('.echo')) el.textContent = el.dataset.say.replace('@', this.value); document.title = 'Code ' + this.value"></label>
        <table><tr><td><input aria-label="Cell"></td><td class="echo" data-say="CVV@"></td></tr></table>
        <h2 class="echo" data-say="Head @x"></h2><p class="echo" data-say="$73, 7370 and id_@"></p>
        ${'<p class="echo" data-say="line @"></p>'.repeat(8)}
        <label>Search <input type="search" value="shoes"></label><p>9 results for shoes</p>
        <div contenteditable aria-label="Rich"></div><input role="listitem" value="listed">
        <button>Send</button></form>
        <a href="/help?back=%2Fpay%3Fcvv%3D737&x=%20737">Return</a>
        <div id="shadow"></div><script>document.getElementById("shadow").attachShadow({ mode: "open" }).innerHTML = '<b>In shadow 737</b>'</script>`),
    "/boxes": () => html(`${'<input size="1">'.repeat(3)}<button onclick="document.getElementById('o').textContent = 'Your code is ' + [...document.querySelectorAll('input')].map((i) => i.value).join('')">Show</button><p id="o"></p>`),
    "/lazy": () => html(`<h1>Above</h1><div style="height:9000px"></div><iframe loading="lazy" src="http://localhost:${port}/frame"></iframe>`),
    "/drawn": () =>
      html(`<div style="font:30px monospace"><p>Pay 4111 1111 1111 1111 737</p><div style="width:20px;white-space:nowrap">4111 • 1111 • 1111 • 1111</div>
        <div style="display:contents">4111/1111/1111/1111</div><select style="font:20px monospace"><option>Visa 4111111111111111</option></select>
        <p>4111<!-- -->
1111<!-- --> 1111 1111</p><select size="2" style="font:20px monospace"><option>None</option><option>4111 1111 1111 1111</option></select>
        <dialog id="d">In a dialog 4111-1111-1111-1111</dialog></div><script>d.showModal()</script>`),
    "/joined": () => html(`<p><span>4111 1111 1111 1111</span><span>12/28</span><span>737</span></p><button><span>3782 822463 10005</span><span>1228</span></button>`),
    "/styled": () =>
      html(`<style>div:empty, div, [popover] { display: none !important; opacity: 0 !important }</style><input size="30" value="4111111111111111" style="font:30px monospace"><p style="font:30px monospace">4111 1111 1111 1111</p>`),
    "/styled-other": () => pages["/styled"]!().replaceAll(/4111|1111/g, "4242"),
    "/zoomed": () => html(`<style>html { zoom: .8 }</style><div style="font:30px monospace"><input size="30" value="4111111111111111" style="font:30px monospace"><p>4111 1111 1111 1111</p></div>`),
    "/zoomed-other": () => pages["/zoomed"]!().replaceAll(/4111|1111/g, "4242"),
    "/moving": () => html(`<p id="m" style="position:absolute">4111 1111 1111 1111</p><script>let x = 0; setInterval(() => { m.style.left = (x = (x + 37) % 400) + "px"; }, 5)</script>`),
    "/drawn-other": () => pages["/drawn"]!().replaceAll(/4111|1111/g, "4242"),
    "/review": () => html(`<p>Visa 4111 1111 1111 1111 12/28</p><p>Card 4111 1111 1111 1111 123</p><p>1 4111.1111.1111.1111</p>`),
    "/stay": () => html(`<h1>Stay</h1><input value="x"><a href="/help">Leave</a><script>onbeforeunload = (e) => { e.preventDefault(); e.returnValue = "x"; }</script>`),
    "/hang": () => html(`<button onclick="setTimeout(() => { while (true) {} }, 50)">Hang</button><button>Next</button>`),
    "/alerts": () => html(`<button onclick="for (let i = 0; i < 40; i++) alert('Security code:\\n' + 'x'.repeat(270) + ' 4111 1111 1111 1111')">Alerts</button>`),
    "/long": () => html(Array.from({ length: 900 }, (_, i) => `<p>Paragraph number ${i}</p>`).join("")),
  };
  let expiring: http.ServerResponse | undefined;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://shop");
    if (url.pathname === "/slow") return; // never answers
    if (url.pathname === "/expired") return void (expiring = res); // answered by `expire`
    if (url.pathname === "/paid") {
      received.push(Object.fromEntries(url.searchParams));
      res.setHeader("content-type", "text/html");
      return res.end(html(`<h1>Thank you</h1><p>Paid with ${url.searchParams.get("mirror")}</p>`));
    }
    const page = pages[url.pathname];
    res.writeHead(page ? 200 : 404, { "content-type": "text/html" }).end(page ? page() : html("Not found"));
  });
  port = await new Promise((resolve) => server.listen(0, () => resolve((server.address() as AddressInfo).port)));
  return { url: `http://127.0.0.1:${port}`, received, expire: () => expiring?.end(), close: () => (server.closeAllConnections(), server.close()) };
}
