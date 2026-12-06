#!/usr/bin/env node
/**
 * LOCAL UI HARNESS — not shipped, not run by CI.
 *
 * Hosts the app the way strad's console does: a host page at `/` with the app
 * in `<iframe sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox">`,
 * served with the console's frame CSP (opaque origin, `connect-src 'none'`),
 * and a host bridge that answers `ui/initialize`, `ui/open-link` and
 * `tools/call`, calls `get_day` and pushes its input and result after
 * `initialized`, forwards arrow keys as `x-strad/key`, and mirrors
 * `x-strad/hash` onto its own URL (an entry for `push: true`), handing Back /
 * Forward's hash down. Tool calls run the REAL server (the built `shared/`)
 * on a MemoryStore seeded with six weeks of diary, with gaps, and eight weeks of
 * body log (weigh-ins, waist, photo links). The food database is the
 * tests' fake nutrition-facts (`shared/test/fake-nutrition.ts`, loaded with
 * Node's type stripping): it knows "rice" and Chipotle's "burrito", and
 * always has a FatSecret row, so the read-only block and its attribution show.
 * The Cooking Journal is the tests' representative notion-fetch fixture
 * (`shared/test/fixtures/cooking-journal.notion-fetch.json`), so "Sync from
 * journal" works.
 *
 *   cd servers/diet-tracker && npm run build && node dev/harness.mjs
 *
 * Then open http://127.0.0.1:8795/ at a 390 px viewport (add ?theme=dark).
 *
 * FAILURE INJECTION, for retry and no-duplicate checks. From the host page:
 *   window.__fail = { mode: "before", count: 1 }   the next write fails without reaching the server
 *   window.__fail = { mode: "after",  count: 1 }   the next write LANDS, then reports failure
 * (only writes are failed; reads always pass). `window.__calls` lists every
 * tools/call the app made, and `POST /rpc` runs a tool directly, so a test can
 * read the diary back with get_log.
 */

import http from "node:http";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";

import { MemoryStore, appHtml, createMCPServer } from "../shared/build/index.js";
import { readFileSync } from "node:fs";
import { nutritionHandler } from "../shared/test/fake-nutrition.ts";

const PORT = Number(process.env.PORT ?? 8795);

// core's reach endpoint, faked: the journal page, and nutrition-facts.
const JOURNAL_PAGE = "cb42d008-7808-4739-a92e-90bcd8472fd9";
const journal = readFileSync(new URL("../shared/test/fixtures/cooking-journal.notion-fetch.json", import.meta.url), "utf8");
const nutrition = nutritionHandler([]);
const reach = () => ({
  async callTool(name, args) {
    if (name === "notion-t3s-marketing__notion-fetch") return { content: [{ type: "text", text: journal }] };
    return (await nutrition(name, args)) ?? { content: [{ type: "text", text: `tool ${name} is not granted` }], isError: true };
  },
  async close() {},
});
const created = createMCPServer({
  version: "harness",
  env: { DIET_TRACKER_STORE: "memory", DIET_TRACKER_TZ: Intl.DateTimeFormat().resolvedOptions().timeZone, DIET_TRACKER_JOURNAL_PAGE_ID: JOURNAL_PAGE },
  store: new MemoryStore(),
  reach,
});
const server = new Server({ name: "strad-diet-tracker", version: "harness" }, { capabilities: { tools: {}, resources: {} } });
await created.registerHandlers(server);
const [a, b] = InMemoryTransport.createLinkedPair();
const mcp = new Client({ name: "harness-host", version: "0" });
await Promise.all([server.connect(a), mcp.connect(b)]);

const call = async (name, args) => {
  const r = await mcp.callTool({ name, arguments: args });
  if (r.isError) throw new Error(r.content[0].text);
  return r.structuredContent;
};

// ── Seed: a library and a week of diary ending yesterday ───────────────
const pad = (n) => String(n).padStart(2, "0");
const local = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const dayOffset = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return local(d); };
const FOODS = [
  { id: "f_oats", name: "Overnight oats", serving_label: "1 jar (250 g)", serving_grams: 250, protein_g: 18, carbs_g: 52, fat_g: 11 },
  { id: "f_yogurt", name: "Greek yogurt", brand: "Fage 2%", serving_label: "170 g", serving_grams: 170, protein_g: 17, carbs_g: 6, fat_g: 3.5 },
  { id: "f_coffee", name: "Latte, oat milk", serving_label: "16 oz", protein_g: 3, carbs_g: 18, fat_g: 7 },
  { id: "f_bowl", name: "Chicken rice bowl", serving_label: "1 bowl", serving_grams: 450, protein_g: 41, carbs_g: 60, fat_g: 16 },
  { id: "f_salad", name: "Kale caesar", serving_label: "1 salad", protein_g: 9, carbs_g: 14, fat_g: 22 },
  { id: "f_salmon", name: "Salmon fillet", serving_label: "150 g", serving_grams: 150, protein_g: 34, carbs_g: 0, fat_g: 18 },
  { id: "f_rice", name: "Jasmine rice, cooked", serving_label: "1 cup (158 g)", serving_grams: 158, protein_g: 4.2, carbs_g: 45, fat_g: 0.4 },
  { id: "f_broccoli", name: "Broccoli, roasted", serving_label: "1 cup", serving_grams: 90, protein_g: 2.5, carbs_g: 6, fat_g: 3 },
  { id: "f_apple", name: "Apple", serving_label: "1 medium", serving_grams: 180, protein_g: 0.5, carbs_g: 25, fat_g: 0.3 },
  { id: "f_almonds", name: "Almonds", serving_label: "1 oz (28 g)", serving_grams: 28, protein_g: 6, carbs_g: 6, fat_g: 14 },
  { id: "f_bar", name: "Protein bar", brand: "RXBAR", serving_label: "1 bar", protein_g: 12, carbs_g: 23, fat_g: 9 },
  { id: "f_eggs", name: "Eggs, scrambled", serving_label: "2 eggs", serving_grams: 100, protein_g: 12, carbs_g: 1, fat_g: 10 },
];
for (const f of FOODS) await call("save_food", f);
await call("save_food", { id: "drink_wine", name: "Wine", kind: "drink", serving_label: "5 oz (148 ml), 13%", serving_grams: 148, protein_g: 0, carbs_g: 4, fat_g: 0, alcohol_g: 15.2, source: "preset" });
await call("set_goal", { protein_g: 160, carbs_g: 220, fat_g: 75, alcohol_g: 14, effective_from: dayOffset(-30) });
const WEEK = {
  breakfast: [["f_oats"], ["f_yogurt", "f_coffee"], ["f_eggs", "f_coffee"]],
  lunch: [["f_bowl"], ["f_salad", "f_apple"], ["f_bowl", "f_apple"]],
  dinner: [["f_salmon", "f_rice", "f_broccoli"], ["f_bowl"], ["f_salmon", "f_rice", "drink_wine"]],
  snack: [["f_almonds"], ["f_bar"], ["f_apple", "f_almonds"]],
};
// Six weeks, with a day off every so often, so Trends has gaps to show.
for (let back = 45; back >= 1; back--) {
  if (back > 7 && back % 6 === 0) continue;
  for (const [slot, menus] of Object.entries(WEEK)) {
    const menu = menus[back % menus.length];
    await call("log_entries", { date: dayOffset(-back), slot, items: menu.map((id) => ({ food_id: id })) });
  }
}
// Today: breakfast is in.
await call("log_entries", { date: dayOffset(0), slot: "breakfast", items: [{ food_id: "f_yogurt", amount: 1 }, { food_id: "f_coffee" }] });

// The body log: a morning weigh-in most days for eight weeks, drifting down,
// a waist measurement and a photo set every Sunday — the last week's set has
// no back photo yet. Fictional numbers.
for (let back = 55; back >= 1; back--) {
  const date = dayOffset(-back);
  if (back % 5 !== 0) {
    const lb = Math.round((186 - (55 - back) * 0.12 + ((back * 7) % 5) * 0.3) * 10) / 10;
    await call("log_measurements", { date, source: "yunmai", readings: [{ metric: "weight", value: lb, unit: "lb", time: "07:05" }, { metric: "body_fat", value: Math.round((22 - (55 - back) * 0.03) * 10) / 10 }] });
  }
  if (new Date(`${date}T12:00:00`).getDay() === 0) {
    await call("log_measurements", { date, readings: [{ metric: "waist", value: Math.round((36.5 - (55 - back) * 0.02) * 10) / 10, unit: "in" }] });
    const poses = back <= 7 ? ["front", "side"] : ["front", "side", "back"];
    await call("log_photos", { date, photos: poses.map((pose) => ({ pose, link: `https://drive.example/${date}/${pose}.jpg` })) });
  }
}

// The console's frame policy (tadasant/strad src/ui/apps.ts frameCsp).
const CSP = [
  "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox",
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join("; ");

const HOST_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>diet-tracker harness</title>
<style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%;display:block}</style></head>
<body><iframe id="app" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"></iframe>
<script>
const params = new URLSearchParams(location.search);
const theme = params.get("theme") || "light";
const frame = document.getElementById("app");
frame.src = "/app" + location.hash;
frame.addEventListener("load", () => {
  window.__loads = (window.__loads || 0) + 1;
  if (window.__loads === 1) return frame.focus();
  frame.remove();
  document.body.textContent = "The app navigated away from itself, so it was closed.";
});
const hashOf = (h) => { try { return new URL(h || "#", location.href).hash; } catch (_) { return null; } };
let followed = [];
window.addEventListener("popstate", () => {
  followed.push(location.hash);
  if (frame.isConnected) frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "x-strad/hash", params: { hash: location.hash.replace(/^#/, "") } }, "*");
});
document.addEventListener("keydown", (e) => {
  if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Escape"].includes(e.key)) {
    frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "x-strad/key", params: { key: e.key } }, "*");
  }
});
window.__calls = [];
window.__fail = null;
const rpc = async (name, args) => {
  const r = await fetch("/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, arguments: args || {} }) });
  return r.json();
};
const WRITES = ["log_entries", "update_entry", "save_food", "set_goal", "log_measurements", "log_photos", "update_body_entry"];
window.addEventListener("message", async (e) => {
  if (e.source !== frame.contentWindow) return;
  const m = e.data;
  if (!m || m.jsonrpc !== "2.0" || !m.method) return;
  const reply = (body) => frame.contentWindow.postMessage({ jsonrpc: "2.0", id: m.id, ...body }, "*");
  if (m.id === undefined) {
    if (m.method === "x-strad/hash") {
      const h = String((m.params && m.params.hash) || "");
      const at = hashOf(h ? "#" + h : "");
      if (at !== location.hash && followed.includes(at)) return;
      followed = [];
      const act = navigator.userActivation;
      const stepped = !act || act.isActive;
      const how = m.params && m.params.push === true && stepped && at !== location.hash ? "pushState" : "replaceState";
      history[how](null, "", location.pathname + location.search + (h ? "#" + h : ""));
      return;
    }
    if (m.method === "ui/notifications/initialized") {
      const send = (method, p) => frame.contentWindow.postMessage({ jsonrpc: "2.0", method, params: p }, "*");
      send("ui/notifications/tool-input", { arguments: {} });
      const j = await rpc("get_day", {});
      send("ui/notifications/tool-result", j.result ?? { content: [{ type: "text", text: j.error?.message ?? "failed" }], isError: true });
    }
    return;
  }
  try {
    if (m.method === "ui/initialize") return reply({ result: { protocolVersion: "2026-01-26", hostInfo: { name: "harness", version: "0" }, hostCapabilities: {}, hostContext: { theme } } });
    if (m.method === "ping") return reply({ result: {} });
    if (m.method === "ui/open-link") { window.open(m.params.url, "_blank", "noopener"); return reply({ result: {} }); }
    if (m.method === "tools/call") {
      const name = m.params.name;
      window.__calls.push({ name, arguments: m.params.arguments });
      const f = window.__fail;
      const failing = f && f.count > 0 && WRITES.includes(name);
      if (failing) f.count -= 1;
      if (failing && f.mode === "before") return reply({ result: { isError: true, content: [{ type: "text", text: "Injected failure: the write never reached the server." }] } });
      const j = await rpc(name, m.params.arguments);
      if (failing) return reply({ result: { isError: true, content: [{ type: "text", text: "Injected failure: the write landed, but the answer was lost." }] } });
      return j.error ? reply({ error: j.error }) : reply({ result: j.result });
    }
    reply({ error: { code: -32601, message: "Method not found: " + m.method } });
  } catch (err) { reply({ error: { code: -32603, message: String(err) } }); }
});
</script></body></html>`;

http
  .createServer(async (req, res) => {
    if (req.method === "GET" && (req.url === "/" || req.url.startsWith("/?"))) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(HOST_PAGE);
    } else if (req.method === "GET" && (req.url === "/app" || req.url.startsWith("/app?") || req.url.startsWith("/app#"))) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": CSP, "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" }).end(appHtml());
    } else if (req.method === "POST" && req.url === "/rpc") {
      let body = "";
      for await (const chunk of req) body += chunk;
      try {
        const p = JSON.parse(body);
        const result = await mcp.callTool({ name: p.name, arguments: p.arguments ?? {} });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result }));
      } catch (err) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: -32603, message: String(err?.message ?? err) } }));
      }
    } else {
      res.writeHead(404).end();
    }
  })
  .listen(PORT, "127.0.0.1", () => console.log(`diet-tracker harness: http://127.0.0.1:${PORT}/`));
