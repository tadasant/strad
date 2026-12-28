import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Express, RequestHandler, Request, Response } from "express";
import { asyncRoute, jsonFailure } from "../http/async-route.ts";
import { denamespace } from "../gateway/adapters/types.ts";
import { event } from "../telemetry/index.ts";
import {
  consolePrincipal,
  refuseTokenSession,
  signedInLabel,
} from "./console-auth.ts";
import {
  decide,
  requireJson,
  withSession,
  type PlaygroundOptions,
} from "./playground.ts";
import { entitledServers } from "../gateway/entitlements.ts";
import { requestToolList } from "../gateway/list-tools.ts";
import type { Registry } from "../gateway/registry.ts";
import {
  compileToolPolicies,
  toolAllowed,
  type ToolPolicies,
} from "../gateway/toolPolicy.ts";
import type { ServerConfig } from "../config/schema.ts";
import { withDeadline } from "../util/deadline.ts";
import { appPwaHead } from "./pwa.ts";
import { esc, jsonForScript, layout, renderMessage } from "./render.ts";
import { param } from "../http/param.ts";

/**
 * `/apps/:server` — the console as an MCP Apps HOST.
 *
 * An MCP App is a page a SERVER ships over MCP: a `ui://` resource with
 * mimeType `text/html;profile=mcp-app`, which a host renders in a sandboxed
 * frame and talks to over `postMessage`. The gateway already relays resources
 * (src/gateway/mcpServer.ts), so any MCP-Apps client pointed at `/mcp` can
 * render one. This makes strad's own console one of those clients, which is
 * how a server whose code strad does not hold — a private image, say — gets a
 * page behind the console's sign-in without strad serving that code as its own.
 *
 * ## The page is the server's, so it runs in NO origin at all
 *
 * The frame is `GET /apps/:server/frame`, and its response carries a
 * `Content-Security-Policy` whose `sandbox` directive (without
 * `allow-same-origin`) gives the document an OPAQUE origin — whether it is
 * framed or opened directly. It cannot read the console's cookies or storage,
 * cannot call a console route with the session, and cannot fetch anything
 * (`connect-src 'none'`). Images, fonts and media load only from the
 * `https://` origins the resource declares under `_meta.ui.csp.resourceDomains`
 * (the MCP Apps field for exactly this), and nothing else loads at all.
 *
 * ## Everything it can DO goes through the bridge on this page
 *
 * The host page answers four JSON-RPC methods from its own frame and no other
 * window: `ui/initialize`, `ping`, `ui/open-link` (http(s) only, new tab,
 * no opener) and `tools/call`. A tool call is POSTed to
 * `/apps/:server/tools/call`, which is the playground's call route under
 * another surface name: the signed-in human's own entitlement, the slug's
 * `tools:` policy on the action, `refuseTokenSession`, and the JSON-only CSRF
 * lock. The route re-namespaces every name onto THIS slug, so an app can call
 * its own server's tools and nothing else. It is the same authority the
 * playground page already gives the same human over the same server — the app
 * is a nicer face on it, not a new capability.
 *
 * The other direction is the app's OWN tools. An app that declares the
 * `tools` capability is asked for them with `tools/list`, and when the browser
 * has WebMCP the host page registers each one on its own `document.modelContext`,
 * where a browser agent in the top frame can find it. A call runs in the app,
 * in the frame, and reaches no server. See `APP_TOOLS_JS`.
 */

/** The MCP Apps mimeType for an HTML UI resource. */
export const MCP_APP_MIME = "text/html;profile=mcp-app";

/** The console URL of one server's app. */
export function appHref(slug: string): string {
  return `/apps/${encodeURIComponent(slug)}`;
}

/**
 * An `https://` origin the CSP may name, or null.
 *
 * Strict because the value is spliced into a header: a `;` or a space would
 * add a directive of the server's choosing. Scheme, host and an optional port,
 * with an optional leading `*.` wildcard label — nothing else survives.
 */
export function cspOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return /^https:\/\/(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/i.test(
    value,
  )
    ? value.toLowerCase()
    : null;
}

/** The frame's whole policy. `domains` has already been through `cspOrigin`. */
export function frameCsp(domains: readonly string[]): string {
  const extra = domains.length ? ` ${domains.join(" ")}` : "";
  return [
    "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox",
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    `img-src data: blob:${extra}`,
    `font-src data:${extra}`,
    `media-src data: blob:${extra}`,
    "connect-src 'none'",
    "frame-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

interface AppResource {
  uri: string;
  html: string;
  domains: string[];
  /**
   * The bare name of the tool that declares this UI, when one does. The host
   * page calls it and hands the page its result, as the spec's lifecycle does.
   */
  tool?: string;
  /** Whether that tool is annotated `readOnlyHint: true`. See `autoTool`. */
  toolReadOnly?: boolean;
}

/** `_meta.ui.resourceUri` (or the deprecated flat `ui/resourceUri`), or null. */
export function toolResourceUri(meta: unknown): string | null {
  const m = meta as
    { ui?: { resourceUri?: unknown }; "ui/resourceUri"?: unknown } | undefined;
  const uri = m?.ui?.resourceUri ?? m?.["ui/resourceUri"];
  return typeof uri === "string" && uri.startsWith("ui://") ? uri : null;
}

/** `_meta.ui.visibility`, defaulting to the spec's `["model", "app"]`. */
export function toolVisibility(meta: unknown): string[] {
  const v = (meta as { ui?: { visibility?: unknown } } | undefined)?.ui
    ?.visibility;
  return Array.isArray(v) ? v.map(String) : ["model", "app"];
}

/** `_meta.ui.csp.resourceDomains`, from wherever the resource put it. */
function declaredDomains(...metas: unknown[]): string[] {
  const out = new Set<string>();
  for (const meta of metas) {
    const ui = (meta as { ui?: { csp?: { resourceDomains?: unknown } } })?.ui;
    const list = ui?.csp?.resourceDomains;
    if (!Array.isArray(list)) continue;
    for (const d of list) {
      const origin = cspOrigin(d);
      if (origin) out.add(origin);
    }
  }
  return [...out];
}

/**
 * The server's app, found the way the spec finds one: a TOOL whose
 * `_meta.ui.resourceUri` names it ("Resource Discovery", SEP-1865), fetched
 * with `resources/read`. A server that lists an app resource no tool points at
 * is still rendered — without an initiating tool call. `uri` narrows the
 * choice when a server ships several. Null when it ships none.
 */
async function loadApp(
  client: Client,
  slug: string,
  uri: string | undefined,
): Promise<AppResource | null> {
  const tools = (await requestToolList(client)).tools;
  const declaring = tools.find((t) => {
    const declared = toolResourceUri(t._meta);
    return declared !== null && (uri === undefined || declared === uri);
  });
  let target = declaring ? toolResourceUri(declaring._meta)! : uri;
  let listedMeta: unknown;
  if (!target) {
    const listed = await client.listResources();
    const entry = listed.resources.find((r) => r.mimeType === MCP_APP_MIME);
    if (!entry) return null;
    target = entry.uri;
    listedMeta = entry._meta;
  }
  const read = await client.readResource({ uri: target });
  for (const content of read.contents) {
    if (content.uri !== target || !("text" in content)) continue;
    if (content.mimeType !== undefined && content.mimeType !== MCP_APP_MIME) {
      continue;
    }
    const parsed = declaring ? denamespace(declaring.name) : null;
    return {
      uri: target,
      html: content.text,
      domains: declaredDomains(listedMeta, content._meta),
      tool: parsed && parsed.slug === slug ? parsed.tool : undefined,
      toolReadOnly: declaring?.annotations?.readOnlyHint === true,
    };
  }
  return null;
}

/**
 * Whether this GET is the console's own navigation, rather than one a link on
 * another site (or an app's popup, whose origin is opaque) started.
 *
 * It matters because loading the host CALLS a tool: the session cookie is
 * SameSite=Lax, so it rides on a cross-site top-level GET, and a link would
 * otherwise run a tool as whoever clicked it. `Sec-Fetch-Site` is absent on old
 * browsers and non-browser clients, which are treated as the console's own.
 */
function sameOriginNavigation(req: Request): boolean {
  const site = req.get("sec-fetch-site");
  return site === undefined || site === "same-origin" || site === "none";
}

/**
 * The tool the host may call on load: the declaring tool, only when it says it
 * changes nothing. A declaring tool that writes waits for the page to ask.
 */
function autoTool(found: AppResource): string | undefined {
  return found.tool && found.toolReadOnly ? found.tool : undefined;
}

/**
 * Every plain link opens a new tab, never the frame itself.
 *
 * The bridge answers the frame's WINDOW, and every document the frame ever
 * holds has the same opaque origin, so a third-party page navigated into it
 * would inherit the bridge. `<base target="_blank">` sends plain links out as
 * popups instead (a popup is a different window and is not answered), and the
 * host tears the bridge down if the frame loads a second document anyway.
 */
export function withBlankTarget(html: string): string {
  const base = '<base target="_blank">';
  // After `<head>`, else after the doctype (ahead of it would put the page in
  // quirks mode), else first.
  const anchor =
    /<head(\s[^>]*)?>/i.exec(html) ?? /^\s*<!doctype[^>]*>/i.exec(html);
  if (anchor) {
    const at = anchor.index + anchor[0].length;
    return html.slice(0, at) + base + html.slice(at);
  }
  return base + html;
}

/**
 * The host page's own policy: nothing may frame it, and IT may frame exactly
 * one path — this slug's frame route.
 *
 * `frame-src` is what makes the bridge's "first document" rule hold without a
 * race. The frame's window is the bridge's only identity, and a document that
 * navigated in (a `target="_self"` link, `location =`, a meta refresh) would
 * run its scripts before the host could notice the second load. Refusing every
 * other URL in the frame means no such document ever loads.
 *
 * The frame's address is `gateway.publicUrl` when the deployment declares one,
 * the way every other absolute URL strad publishes is. Behind an edge proxy
 * that rewrites `Host` to the platform's own ingress name, the request's `Host`
 * names a hostname the browser never loaded, and a policy built from it alone
 * refuses the frame. The request's `Host` is listed BESIDE it, so the console
 * still frames its apps when opened on another hostname (the ingress name, a
 * local rig). Both are pinned to this one path, so neither widens what the
 * frame may load. The `Host` source is scheme-less, so it inherits the page's
 * scheme behind a TLS-terminating proxy; a Host header that is not a plain
 * host[:port] contributes nothing, and with neither source the frame loads
 * nothing.
 */
export function hostCsp(
  req: Request,
  slug: string,
  publicUrl?: string,
): string {
  const path = `${appHref(slug)}/frame`;
  const sources: string[] = [];
  const declared = publicOrigin(publicUrl);
  if (declared) sources.push(`${declared}${path}`);
  const host = req.get("host") ?? "";
  if (
    /^[a-z0-9.-]+(:\d{1,5})?$/i.test(host) &&
    (!declared || new URL(declared).host.toLowerCase() !== host.toLowerCase())
  ) {
    sources.push(`${host}${path}`);
  }
  const frame = sources.length > 0 ? sources.join(" ") : "'none'";
  return `frame-ancestors 'none'; frame-src ${frame}`;
}

/** The declared public origin, or undefined when there is none to use. */
function publicOrigin(publicUrl: string | undefined): string | undefined {
  if (!publicUrl) return undefined;
  try {
    const url = new URL(publicUrl);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.origin
      : undefined;
  } catch {
    return undefined;
  }
}

function queryUri(req: Request): string | undefined {
  return typeof req.query.uri === "string" && req.query.uri.startsWith("ui://")
    ? req.query.uri
    : undefined;
}

export function mountApps(
  app: Express,
  gate: RequestHandler,
  opts: PlaygroundOptions,
): void {
  const policies = compileToolPolicies(opts.config);
  const discovery = new AppDiscovery(opts.registry, policies);

  // The launcher: every app this console identity may open. Behind the gate,
  // so an anonymous request learns nothing about which servers ship one.
  app.get(
    "/apps",
    gate,
    asyncRoute(async (_req: Request, res: Response) => {
      const entitled = entitledServers(consolePrincipal(res), opts.config);
      const servers = opts.config.servers.filter(
        (s) => s.enabled && entitled.has(s.slug) && opts.registry.has(s.slug),
      );
      const found = await discovery.scan(servers.map((s) => s.slug));
      res
        .set("Cache-Control", "no-store")
        .type("html")
        .send(
          renderAppLauncher({
            apps: servers.filter((s) => found.get(s.slug) === "app"),
            unreachable: servers.filter(
              (s) => found.get(s.slug) === "unreachable",
            ),
            signedInAs: signedInLabel(res),
          }),
        );
    }, jsonFailure("apps_index")),
  );

  // The host page. Deliberately NOT the console layout: the app is the page,
  // and a phone should spend its screen on it, so the chrome is one thin bar.
  app.get(
    "/apps/:server",
    gate,
    asyncRoute(async (req: Request, res: Response) => {
      const slug = param(req, "server");
      const signedInAs = signedInLabel(res);
      const decision = decide(res, opts.config, slug);
      if (!decision.ok) {
        res
          .status(decision.status)
          .type("html")
          .send(
            renderMessage({
              title: `${slug} · app`,
              signedInAs,
              heading: decision.heading,
              sub: decision.detail,
              tone: "warn",
              nav: "apps",
            }),
          );
        return;
      }
      await withSession(
        req,
        res,
        opts,
        policies,
        async (client, server) => {
          const found = await loadApp(client, server.slug, queryUri(req));
          if (!found) {
            res
              .status(404)
              .type("html")
              .send(
                renderMessage({
                  title: `${server.slug} · app`,
                  signedInAs,
                  heading: "This server ships no app",
                  sub:
                    `${server.slug} lists no ${MCP_APP_MIME} resource, so there ` +
                    `is nothing to render. Its tools are in the playground.`,
                  tone: "info",
                  nav: "apps",
                }),
              );
            return;
          }
          res
            .set("Cache-Control", "no-store")
            .set(
              "Content-Security-Policy",
              hostCsp(req, server.slug, opts.config.gateway.publicUrl),
            )
            .set("X-Frame-Options", "DENY");
          if (!sameOriginNavigation(req)) {
            // Arrived from another site: no tool runs until the human clicks,
            // and the click is a same-origin navigation.
            res.type("html").send(
              renderOpenPrompt({
                title: server.title ?? server.slug,
                href: req.originalUrl,
                signedInAs,
              }),
            );
            return;
          }
          res.type("html").send(
            renderAppHost({
              slug: server.slug,
              title: server.title ?? server.slug,
              uri: found.uri,
              tool: autoTool(found),
              signedInAs,
            }),
          );
        },
        "app",
      );
    }, jsonFailure("apps_page")),
  );

  // The frame: the server's own HTML, in an opaque origin. See the header.
  app.get(
    "/apps/:server/frame",
    gate,
    asyncRoute(async (req: Request, res: Response) => {
      await withSession(
        req,
        res,
        opts,
        policies,
        async (client, server) => {
          const found = await loadApp(client, server.slug, queryUri(req));
          if (!found) {
            res.status(404).type("text").send("no app");
            return;
          }
          res
            .set("Content-Security-Policy", frameCsp(found.domains))
            .set("X-Content-Type-Options", "nosniff")
            .set("Referrer-Policy", "no-referrer")
            .set("Cache-Control", "no-store")
            .type("html")
            .send(withBlankTarget(found.html));
        },
        "app",
      );
    }, jsonFailure("apps_frame")),
  );

  // The bridge's one door into a server. The playground's call route, under
  // the "app" surface, with the same three locks in front of it.
  app.post(
    "/apps/:server/tools/call",
    gate,
    refuseTokenSession,
    requireJson,
    asyncRoute(
      async (req: Request, res: Response) => {
        const body = req.body as {
          tool?: unknown;
          arguments?: unknown;
          initial?: unknown;
        };
        const tool = typeof body?.tool === "string" ? body.tool : "";
        if (!tool) {
          res
            .status(400)
            .json({ ok: false, error: "A tool name is required." });
          return;
        }
        if (
          body.arguments !== undefined &&
          (typeof body.arguments !== "object" ||
            body.arguments === null ||
            Array.isArray(body.arguments))
        ) {
          res
            .status(400)
            .json({ ok: false, error: "Arguments must be a JSON object." });
          return;
        }
        const args = (body.arguments ?? {}) as Record<string, unknown>;
        await withSession(
          req,
          res,
          opts,
          policies,
          async (client, server) => {
            // Always THIS slug. A namespaced name for another slug is taken
            // as a bare name here, and fails as one.
            const parsed = denamespace(tool);
            const bare =
              parsed && parsed.slug === server.slug ? parsed.tool : tool;
            const name = `${server.slug}__${bare}`;
            // VISIBILITY, as the spec puts it: "Host MUST reject `tools/call`
            // requests from apps for tools that don't include `app` in
            // visibility". A tool the listing does not carry is left to the
            // gateway, which refuses it on the action anyway.
            const listed = (await requestToolList(client)).tools.find(
              (t) => t.name === name,
            );
            //
            // The ONE exception is the host's own opening call: the spec makes
            // it host-initiated, not app-initiated, so a model-only declaring
            // tool still opens its UI. Only for a tool that declares a UI and
            // says it changes nothing — the same rule the host page applies
            // before it makes the call at all (`autoTool`).
            const opening =
              body.initial === true &&
              Object.keys(args).length === 0 &&
              listed !== undefined &&
              toolResourceUri(listed._meta) !== null &&
              listed.annotations?.readOnlyHint === true;
            if (!listed) {
              res.status(404).json({
                ok: false,
                error: `${server.slug} does not list a tool named ${bare}.`,
              });
              return;
            }
            if (!opening && !toolVisibility(listed._meta).includes("app")) {
              res.status(403).json({
                ok: false,
                error: `${bare} is not callable from an app (its visibility excludes "app").`,
              });
              return;
            }
            event({
              evt: "ui.app.tool_call",
              principal: consolePrincipal(res).id,
              server: server.slug,
              tool: bare,
            });
            const result = await client.callTool({
              name,
              arguments: args,
            });
            res.json({ ok: true, result });
          },
          "app",
        );
      },
      jsonFailure("apps_call", {
        ok: false,
        error: "The console hit an unexpected error.",
      }),
    ),
  );
}

/** What a scan found for one slug. */
type Scan = "app" | "none" | "unreachable";

/**
 * Which slugs ship an MCP App, by the same two tests `loadApp` finds one with:
 * a tool this slug's policy allows whose `_meta.ui.resourceUri` names a
 * `ui://` page, or failing that a listed resource of the MCP App mimeType.
 *
 * Read straight off the registry's long-lived adapters, in parallel, each
 * under its own deadline, so one dead upstream costs the page a few seconds
 * rather than the page. A tool list does not depend on who is asking — the
 * entitlement filter is applied by the caller, per request — so an answer is
 * kept for a few minutes. A slug that could not be listed is NOT kept: it is
 * asked again on the next load.
 */
export class AppDiscovery {
  private readonly known = new Map<string, { at: number; scan: Scan }>();
  /** Probes in flight, so concurrent loads share one per slug. */
  private readonly pending = new Map<string, Promise<Scan>>();

  constructor(
    private readonly registry: Registry,
    private readonly policies: ToolPolicies,
    private readonly ttlMs = 5 * 60_000,
    private readonly deadlineMs = 5_000,
  ) {}

  async scan(slugs: readonly string[]): Promise<Map<string, Scan>> {
    const now = Date.now();
    const entries = await Promise.all(
      slugs.map(async (slug): Promise<[string, Scan]> => {
        const hit = this.known.get(slug);
        if (hit && now - hit.at < this.ttlMs) return [slug, hit.scan];
        let inflight = this.pending.get(slug);
        if (!inflight) {
          inflight = this.probe(slug).finally(() => this.pending.delete(slug));
          this.pending.set(slug, inflight);
        }
        const scan = await inflight;
        if (scan !== "unreachable") this.known.set(slug, { at: now, scan });
        return [slug, scan];
      }),
    );
    return new Map(entries);
  }

  private async probe(slug: string): Promise<Scan> {
    const adapter = this.registry.get(slug);
    if (!adapter) return "unreachable";
    try {
      const tools = await withDeadline(
        () => adapter.listTools(),
        this.deadlineMs,
        `apps: list ${slug}`,
      );
      const policy = this.policies.get(slug);
      if (
        tools.some(
          (t) =>
            toolAllowed(policy, t.name) && toolResourceUri(t._meta) !== null,
        )
      ) {
        return "app";
      }
      if (!adapter.listResources) return "none";
      const listResources = adapter.listResources.bind(adapter);
      const resources = await withDeadline(
        () => listResources(),
        this.deadlineMs,
        `apps: list resources ${slug}`,
      );
      return resources.some((r) => r.mimeType === MCP_APP_MIME)
        ? "app"
        : "none";
    } catch {
      return "unreachable";
    }
  }
}

/**
 * `/apps` — the launcher. One card per app this console identity may open,
 * each a link to its host page, which is also the page to add to a home
 * screen. A server that could not be asked is named separately rather than
 * silently missing, since "it ships no app" and "it did not answer" are
 * different facts.
 */
export function renderAppLauncher(opts: {
  apps: ServerConfig[];
  unreachable: ServerConfig[];
  signedInAs?: string;
}): string {
  const card = (server: ServerConfig): string => {
    const title = server.title ?? server.slug;
    const restated =
      title === server.slug ? "" : `<code>${esc(server.slug)}</code>`;
    return `    <a class="card card-link" href="${esc(appHref(server.slug))}">
      <div class="card-head"><span class="card-title">${esc(title)}</span></div>
      ${server.description ? `<p class="card-desc">${esc(server.description)}</p>` : ""}
      <div class="card-foot">${restated}<span class="card-cta">Open →</span></div>
    </a>`;
  };
  const body = `
<section class="intro">
  <h1>Apps</h1>
  <p class="lede">Pages your servers ship as MCP Apps, rendered here behind your console
    sign-in. Each one installs as its own app: open it, then use your browser's
    <strong>Add to Home Screen</strong> (Safari: the share button) to get an icon that opens
    straight into it.</p>
</section>

<section class="panel">
  <div class="panel-head">
    <h2>Open one</h2>
    <span class="panel-note">${opts.apps.length} app${opts.apps.length === 1 ? "" : "s"} you may open</span>
  </div>
${
  opts.apps.length
    ? `  <div class="card-grid">
${opts.apps.map(card).join("\n")}
  </div>`
    : `  <p class="empty">None of the servers your console identity may open ships an MCP App.</p>`
}
</section>
${
  opts.unreachable.length
    ? `
<section class="panel">
  <div class="panel-head">
    <h2>Did not answer</h2>
    <span class="panel-note">could not list tools · asked again on the next load</span>
  </div>
  <p class="empty">${opts.unreachable.map((s) => `<code>${esc(s.slug)}</code>`).join(" ")}</p>
</section>`
    : ""
}
<style>.card-foot .card-cta{margin-left:auto}</style>`;
  return layout({
    title: "Apps",
    body,
    signedInAs: opts.signedInAs,
    nav: "apps",
    brandHref: "/",
    footNote: "MCP Apps · each installable on its own",
  });
}

/** The page a cross-site arrival gets: one same-origin link, and no tool run. */
export function renderOpenPrompt(opts: {
  title: string;
  href: string;
  signedInAs?: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>${esc(opts.title)} · strad</title>
<style>
  body { margin: 0; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f6f5f2; color: #333; }
  main { max-width: 32rem; margin: 18vh auto; padding: 0 20px; text-align: center; }
  a.open { display: inline-block; margin-top: 12px; padding: 10px 22px; border-radius: 999px; background: #111; color: #fff; text-decoration: none; font-weight: 600; }
  p.who { color: #888; font-size: 13px; }
</style>
</head>
<body>
<main>
  <h1>${esc(opts.title)}</h1>
  <p>You followed a link from outside the console. Opening this app runs its tools as you.</p>
  <a class="open" href="${esc(opts.href)}">Open</a>
  ${opts.signedInAs ? `<p class="who">${esc(opts.signedInAs)}</p>` : ""}
</main>
<script>
  // The server never sees the fragment, so the link it wrote has none: carry
  // this page's hash over, or a shared #listing is lost on the click.
  document.querySelector("a.open").hash = location.hash;
</script>
</body>
</html>`;
}

/**
 * The host page's address-bar hand-over, as browser source: the host page
 * inlines it, and `test/ui.apps.test.ts` runs it in `node:vm`. The frame is
 * opaque-origin and cannot read this page's URL, so the app's own state in the
 * address bar (`?updated=`, `#listing`) reaches it only on its src, and comes
 * back only as a notification the host mirrors.
 *
 * Two params are the HOST's and never the app's. `uri` picks which `ui://`
 * page to frame; `token` is the console gate's sign-in token, which must never
 * reach third-party page code, nor be planted on the address bar by it. Both
 * are dropped on the way in, bracketed `qs` forms included, and on the way back
 * `uri` is kept from the address bar while `token` is never written. Every
 * other param is the app's. It rides after the frame route's own `uri`, and
 * `frame-src` matches the path, so it widens nothing the frame may load.
 */
export const ADDRESS_JS = `
function isHostParam(k) {
  return /^(uri|token)(\\[|$)/.test(k);
}
function appParams(search) {
  const all = new URLSearchParams(search);
  const out = new URLSearchParams();
  all.forEach((v, k) => { if (!isHostParam(k)) out.append(k, v); });
  return out;
}
function frameSrcFor(base, search, hash) {
  const extra = appParams(search).toString();
  const src = extra ? base + (base.indexOf("?") === -1 ? "?" : "&") + extra : base;
  return src + (hash.length > 1 ? hash : "");
}
function hostUrlFor(pathname, search, hash, appSearch) {
  const keep = new URLSearchParams(search);
  const out = new URLSearchParams();
  if (keep.has("uri")) out.set("uri", keep.get("uri"));
  appParams(appSearch.replace(/^[?]/, "")).forEach((v, k) => out.append(k, v));
  const q = out.toString();
  return pathname + (q ? "?" + q : "") + hash;
}`;

/**
 * The bounds on what an app may put on the host page's WebMCP surface. The
 * counts and timeouts are the spec's recommendations ("Resource Limits"); the
 * schema cap is twice the Zimmer extension's 8,000, so a schema the extension
 * would keep is never the host's reason to drop a tool.
 * `maxRawPerPage` bounds the work one `tools/list` reply can cost, invalid
 * entries included, and `minRelistMs` spaces out listings an app keeps asking
 * for.
 */
export const APP_TOOL_LIMITS = {
  maxTools: 50,
  maxPages: 5,
  maxRawPerPage: 100,
  maxSchemaChars: 16_000,
  maxDescriptionChars: 4000,
  maxTitleChars: 200,
  maxResultChars: 1_000_000,
  listTimeoutMs: 10_000,
  callTimeoutMs: 30_000,
  minRelistMs: 250,
} as const;

/**
 * APP-REGISTERED TOOLS, re-exposed as WebMCP tools on the host page, as
 * browser source: the host page inlines it, and `test/ui.apps.webmcp.test.ts`
 * runs it in `node:vm`.
 *
 * A browser agent reads `document.modelContext` in the TOP frame, and the app
 * runs in an opaque-origin frame no agent will approve, so the host does the
 * bridging over the MCP Apps wire ("Standard MCP Messages"): an app that
 * declares `appCapabilities.tools` in its first `ui/initialize` is sent
 * `tools/list` once it is initialized, and again on each
 * `notifications/tools/list_changed`. Each listed tool is registered here with
 * `registerTool`, under the app's own name, and its `execute` sends
 * `tools/call` into the frame. This is the only place the host sends the frame
 * a REQUEST, so the ids are the host's own and the frame's replies are matched
 * against them and nothing else. An agent's abort cancels the call
 * (`notifications/cancelled`).
 *
 * Everything from the frame is untrusted: names must be WebMCP names, the
 * schema must be a JSON object under a size cap, the counts are capped, and
 * every request times out. A tool is marked `untrustedContentHint`, because
 * its result is the app's words. A listing that fails keeps the tools already
 * registered. With no `modelContext`, or an app that declares no tools, this
 * does nothing at all — not even the `tools/list`.
 *
 * An app's `isError` result RESOLVES, as `{isError: true, content}`, rather
 * than throwing as the spec's mirrored direction says: WebMCP turns a rejected
 * `execute` into a bare "tool rejected", and the agent would never see why.
 */
export const APP_TOOLS_JS = `
const APP_TOOL_LIMITS = ${JSON.stringify(APP_TOOL_LIMITS)};
function appToolDescriptor(t) {
  const L = APP_TOOL_LIMITS;
  if (!t || typeof t !== "object") return null;
  if (typeof t.name !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(t.name)) return null;
  const title = typeof t.title === "string" && t.title.trim() ? t.title.slice(0, L.maxTitleChars) : "";
  // WebMCP refuses an empty description; MCP makes it optional.
  const description = typeof t.description === "string" && t.description.trim() ? t.description : title || t.name;
  let schema = t.inputSchema === undefined ? { type: "object", properties: {} } : t.inputSchema;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return null;
  let text;
  try { text = JSON.stringify(schema); } catch (_) { return null; }
  if (typeof text !== "string" || text.length > L.maxSchemaChars) return null;
  schema = JSON.parse(text);
  schema.type = "object";
  const out = {
    name: t.name,
    description: description.slice(0, L.maxDescriptionChars),
    inputSchema: schema,
    readOnly: !!(t.annotations && typeof t.annotations === "object" && t.annotations.readOnlyHint === true),
    destructive: !!(t.annotations && typeof t.annotations === "object" && t.annotations.destructiveHint === true),
  };
  if (title) out.title = title;
  return out;
}
function appToolOutput(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("The app answered with no result.");
  const content = Array.isArray(result.content) ? result.content : [];
  const sc = result.structuredContent;
  const allText = content.length > 0 && content.every((c) => c && c.type === "text" && typeof c.text === "string");
  let out;
  if (result.isError === true) out = { isError: true, content };
  else if (sc && typeof sc === "object" && !Array.isArray(sc)) out = sc;
  else if (allText) out = content.map((c) => c.text).join("\\n");
  else out = { content };
  let size;
  try { size = typeof out === "string" ? out.length : JSON.stringify(out).length; } catch (_) { size = Infinity; }
  if (!(size <= APP_TOOL_LIMITS.maxResultChars)) throw new Error("The app's result is too large.");
  return out;
}
function createAppTools(post, modelContext) {
  const L = APP_TOOL_LIMITS;
  const mc = modelContext && typeof modelContext.registerTool === "function" ? modelContext : null;
  let declared = false;
  let initializedOnce = false;
  let ready = false;
  let open = true;
  let seq = 0;
  const pending = new Map();
  let registered = [];
  let listing = null;
  let again = false;
  const request = (method, params, ms, signal) => new Promise((resolve, reject) => {
    if (!open) return reject(new Error("The app is closed."));
    if (signal && signal.aborted) return reject(new Error("The call was cancelled."));
    const id = "strad-host-" + (++seq);
    const done = () => {
      pending.delete(id);
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error("The app did not answer " + method + " within " + ms / 1000 + "s."));
    }, ms);
    const onAbort = () => {
      done();
      post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "cancelled by the agent" } });
      reject(new Error("The call was cancelled."));
    };
    if (signal) signal.addEventListener("abort", onAbort);
    pending.set(id, { resolve: (v) => { done(); resolve(v); }, reject: (e) => { done(); reject(e); } });
    post({ jsonrpc: "2.0", id, method, params });
  });
  const unregisterAll = () => {
    const old = registered;
    registered = [];
    for (const r of old) {
      r.gone = true;
      try { if (r.controller) r.controller.abort(); } catch (_) {}
      try { if (r.handle && typeof r.handle.unregister === "function") r.handle.unregister(); } catch (_) {}
      try { if (typeof mc.unregisterTool === "function") mc.unregisterTool(r.name); } catch (_) {}
    }
  };
  const call = async (name, input, signal) => {
    let args = input === undefined || input === null ? {} : input;
    if (typeof args === "string") {
      try { args = JSON.parse(args); } catch (_) { throw new Error("The input is not valid JSON."); }
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("The input must be a JSON object.");
    return appToolOutput(await request("tools/call", { name, arguments: args }, L.callTimeoutMs, signal));
  };
  const registerAll = (tools) => {
    unregisterAll();
    for (const t of tools) {
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const entry = { name: t.name, controller, handle: null, gone: false };
      const def = {
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        // WebMCP has no destructiveHint; consequentialHint is its nearest word.
        annotations: { readOnlyHint: t.readOnly, consequentialHint: t.destructive, untrustedContentHint: true },
        execute: (input, opts) => call(t.name, input, opts && opts.signal),
      };
      if (t.title) def.title = t.title;
      const refused = (err) => {
        if (entry.gone) return;
        registered = registered.filter((r) => r !== entry);
        try { console.warn("strad: the browser refused app tool " + t.name + ": " + String((err && err.message) || err)); } catch (_) {}
      };
      registered.push(entry);
      try {
        const h = controller ? mc.registerTool(def, { signal: controller.signal }) : mc.registerTool(def);
        // The current API answers a promise, which also rejects when the
        // signal aborts; an older one answered a handle with unregister().
        if (h && typeof h.then === "function") h.then(null, refused);
        else entry.handle = h;
      } catch (err) { refused(err); }
    }
  };
  const listAll = async () => {
    const out = [];
    const seen = new Set();
    let cursor;
    for (let page = 0; page < L.maxPages && out.length < L.maxTools; page++) {
      const r = await request("tools/list", cursor === undefined ? {} : { cursor }, L.listTimeoutMs);
      if (!r || typeof r !== "object" || !Array.isArray(r.tools)) throw new Error("bad tools/list result");
      for (const raw of r.tools.slice(0, L.maxRawPerPage)) {
        if (out.length >= L.maxTools) break;
        const t = appToolDescriptor(raw);
        if (!t || seen.has(t.name)) continue;
        seen.add(t.name);
        out.push(t);
      }
      cursor = typeof r.nextCursor === "string" && r.nextCursor && r.nextCursor.length <= 1024 ? r.nextCursor : undefined;
      if (cursor === undefined) break;
    }
    return out;
  };
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  // One listing at a time, at least minRelistMs apart. A change announced
  // mid-listing lists once more after it, however many announcements arrived,
  // and only the newest listing is registered. A listing that fails keeps
  // what is registered.
  const refresh = () => {
    if (!mc || !declared || !ready || !open) return Promise.resolve();
    if (listing) { again = true; return listing; }
    listing = (async () => {
      do {
        again = false;
        let tools = null;
        try { tools = await listAll(); } catch (_) {}
        if (!open) return;
        if (!again && tools) registerAll(tools);
        if (again) await pause(L.minRelistMs);
      } while (again && open);
    })().finally(() => { listing = null; });
    return listing;
  };
  return {
    // Only the first ui/initialize decides: the spec has one per View.
    initialize(params) {
      if (initializedOnce) return;
      initializedOnce = true;
      const caps = params && typeof params === "object" ? params.appCapabilities : null;
      declared = !!(caps && typeof caps === "object" && caps.tools && typeof caps.tools === "object");
    },
    initialized() { ready = true; return refresh(); },
    listChanged: () => refresh(),
    // A reply to one of the host's own requests. False for anything else.
    response(m) {
      const p = pending.get(m.id);
      if (!p) return false;
      if (m.error) p.reject(new Error(String((m.error && m.error.message) || "error").slice(0, 2000)));
      else p.resolve(m.result);
      return true;
    },
    close() {
      open = false;
      for (const p of [...pending.values()]) p.reject(new Error("The app is closed."));
      pending.clear();
      if (mc) unregisterAll();
    },
    registeredNames: () => registered.map((r) => r.name),
  };
}`;

/** The host page: a thin bar, the sandboxed frame, and the bridge. */
export function renderAppHost(opts: {
  slug: string;
  title: string;
  uri: string;
  /** The tool that declares this UI. Called once the page has initialized. */
  tool?: string;
  signedInAs?: string;
}): string {
  const frameSrc = `${appHref(opts.slug)}/frame?uri=${encodeURIComponent(opts.uri)}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="robots" content="noindex, nofollow" />
<title>${esc(opts.title)} · strad</title>
${appPwaHead({ slug: opts.slug, name: opts.title })}
<style>
  html, body { margin: 0; height: 100%; background: #f6f5f2; }
  body { display: flex; flex-direction: column; font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #444; }
  .bar { display: flex; align-items: center; gap: 10px; padding: 6px 14px; padding-top: max(6px, env(safe-area-inset-top)); padding-left: max(14px, env(safe-area-inset-left)); padding-right: max(14px, env(safe-area-inset-right)); border-bottom: 1px solid #e4e1db; background: #fff; flex: none; }
  .bar a { color: inherit; text-decoration: none; }
  .bar .brand { font-weight: 650; color: #111; }
  .bar .slug { color: #888; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bar .who { margin-left: auto; color: #888; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  iframe { flex: 1; width: 100%; border: 0; display: block; background: #fff; }
</style>
</head>
<body>
<div class="bar">
  <a class="brand" href="/connectors">strad</a>
  <a class="slug" href="/playground/${esc(encodeURIComponent(opts.slug))}" title="open this server in the playground">${esc(opts.slug)}</a>
  ${opts.signedInAs ? `<span class="who">${esc(opts.signedInAs)}</span>` : ""}
</div>
<noscript><p style="padding:16px">This app needs JavaScript.</p></noscript>
<script>
(() => {
  const slug = ${jsonForScript(opts.slug)};
  const initialTool = ${opts.tool ? jsonForScript(opts.tool) : "null"};
  // Built here rather than in the markup so it loads EXACTLY ONE document,
  // with the address bar's query (minus uri) and hash already on it: the frame
  // is opaque-origin and cannot see this page's URL, so both are handed over
  // on its src, and their changes are mirrored back (x-strad/search and
  // x-strad/hash below). ADDRESS_JS is the whole rule.
${ADDRESS_JS}
${APP_TOOLS_JS}
  // History belongs to THIS page. The frame cannot keep its own: a traversal
  // or a parent-set fragment reloads an opaque-origin frame, which the bridge
  // below treats as the app navigating away. So an app that wants Back asks for
  // an entry (x-strad/hash with push: true) and is told the hash Back or
  // Forward restored (popstate, below). Its query only ever replaces.
  let frameSearch = location.search;
  const hashOf = (h) => { try { return new URL(h || "#", location.href).hash; } catch (_) { return null; } };
  // Hashes sent down on Back / Forward that the app has not caught up with.
  let followed = [];
  const frame = document.createElement("iframe");
  frame.id = "app";
  frame.title = ${jsonForScript(opts.title)};
  frame.setAttribute("sandbox", "allow-scripts allow-popups allow-popups-to-escape-sandbox");
  // The app's tools reach WebMCP through THIS page only (APP_TOOLS_JS). A frame
  // that registered its own as well would show the agent each one twice.
  frame.setAttribute("allow", "tools 'none'");
  frame.referrerPolicy = "no-referrer";
  frame.src = frameSrcFor(${jsonForScript(frameSrc)}, location.search, location.hash);
  // THE BRIDGE BELONGS TO THE FIRST DOCUMENT. Every document this frame could
  // hold has the same opaque origin, so the window is the only identity — and
  // a second load means the app navigated the frame somewhere. Fail closed:
  // drop the frame and the bridge with it.
  let loads = 0;
  let bridgeOpen = true;
  frame.addEventListener("load", () => {
    loads += 1;
    if (loads === 1) { try { frame.focus(); } catch (_) {} return; }
    bridgeOpen = false;
    appTools.close();
    frame.remove();
    const p = document.createElement("p");
    p.style.padding = "16px";
    p.textContent = "The app navigated away from itself, so it was closed. Reload to open it again.";
    document.body.appendChild(p);
  });
  document.body.appendChild(frame);
  // Back / Forward (or a hash typed into the address bar): tell the app the
  // hash it is at now. The query stays the app's latest — an older entry can
  // carry one the app has since replaced, and the address bar shows the app.
  window.addEventListener("popstate", () => {
    followed.push(location.hash);
    try { history.replaceState(history.state, "", hostUrlFor(location.pathname, location.search, location.hash, frameSearch)); } catch (_) {}
    send({ jsonrpc: "2.0", method: "x-strad/hash", params: { hash: location.hash.replace(/^#/, "") } });
  });
  // Keys go to whichever document has focus. Focus the app on load (above),
  // and forward the navigation keys pressed on THIS page into it, so a click on
  // the bar does not silently break arrow-key paging.
  const FORWARDED = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Escape"];
  window.addEventListener("keydown", (e) => {
    if (!FORWARDED.includes(e.key) || e.altKey || e.ctrlKey || e.metaKey) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    e.preventDefault();
    send({ jsonrpc: "2.0", method: "x-strad/key", params: { key: e.key } });
  });
  const callTool = async (name, args, initial) => {
    const r = await fetch("/apps/" + encodeURIComponent(slug) + "/tools/call", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ tool: name, arguments: args || {}, initial: initial === true }),
    });
    let body = null;
    try { body = await r.json(); } catch (_) {}
    if (body && body.ok) return body.result;
    throw new Error((body && body.error) || ("HTTP " + r.status));
  };
  // The spec's lifecycle: the tool that declares this UI is CALLED, and the
  // page gets its input and result as notifications once it has initialized.
  let started = false;
  const startInitialTool = async () => {
    if (started || !initialTool) return;
    started = true;
    send({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: {} } });
    let result;
    try { result = await callTool(initialTool, {}, true); }
    catch (err) { result = { isError: true, content: [{ type: "text", text: String((err && err.message) || err) }] }; }
    send({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: result });
  };
  const send = (msg) => bridgeOpen && frame.contentWindow && frame.contentWindow.postMessage(msg, "*");
  // The app's own tools, on THIS page's WebMCP surface (APP_TOOLS_JS). Chrome
  // ships it as document.modelContext, older builds as navigator.modelContext;
  // with neither, the app is never asked for its tools.
  const appTools = createAppTools(send, document.modelContext || navigator.modelContext);
  const theme = () => (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  window.addEventListener("message", async (e) => {
    // Only this page's own frame. Its origin is opaque ("null"), so the
    // window, not the origin, is what identifies it.
    if (!bridgeOpen || e.source !== frame.contentWindow) return;
    const m = e.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.method === undefined) {
      // A reply. The host sends the frame requests only for its tools, and
      // appTools drops any id it did not issue.
      if (typeof m.id === "string") appTools.response(m);
      return;
    }
    if (typeof m.method !== "string") return;
    if (m.id === undefined || m.id === null) {
      // Notifications need no answer. "initialized" is the one the host waits
      // for before it sends the page anything.
      if (m.method === "ui/notifications/initialized") { void startInitialTool(); void appTools.initialized(); }
      if (m.method === "notifications/tools/list_changed") void appTools.listChanged();
      if (m.method === "x-strad/search") {
        const q = m.params && m.params.search;
        if (typeof q === "string") {
          frameSearch = q;
          try { history.replaceState(null, "", hostUrlFor(location.pathname, location.search, location.hash, q)); } catch (_) {}
        }
      }
      if (m.method === "x-strad/hash") {
        const h = String((m.params && m.params.hash) || "");
        const at = hashOf(h ? "#" + h : "");
        // The app following a hash sent down, after the address bar has moved
        // on again (Back pressed twice): stale, and the next report settles it.
        if (at !== location.hash && followed.includes(at)) return;
        followed = [];
        // An entry only for a step the person took (a click in the frame
        // activates this page too), and never for the hash already showing:
        // an app cannot fill the tab's history, and neither its echo of a Back
        // nor its first report on load is a step Back has to go through.
        const act = navigator.userActivation;
        const stepped = !act || act.isActive;
        const how = m.params && m.params.push === true && stepped && at !== location.hash ? "pushState" : "replaceState";
        try { history[how](null, "", h ? "#" + h : location.pathname + location.search); } catch (_) {}
      }
      return;
    }
    const reply = (body) => send(Object.assign({ jsonrpc: "2.0", id: m.id }, body));
    const params = m.params || {};
    try {
      switch (m.method) {
        case "ui/initialize":
          appTools.initialize(params);
          return reply({ result: {
            protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2026-01-26",
            hostInfo: { name: "strad console", version: "1" },
            hostCapabilities: { openLinks: {}, serverTools: {} },
            hostContext: { theme: theme(), displayMode: "fullscreen", platform: "web" },
          } });
        case "ping":
          return reply({ result: {} });
        case "ui/open-link": {
          const url = String(params.url || "");
          if (!/^https?:\\/\\//i.test(url)) return reply({ error: { code: -32602, message: "only http(s) links open" } });
          window.open(url, "_blank", "noopener,noreferrer");
          return reply({ result: {} });
        }
        case "tools/call":
          try { return reply({ result: await callTool(params.name, params.arguments) }); }
          catch (err) { return reply({ error: { code: -32000, message: String((err && err.message) || err) } }); }
        default:
          return reply({ error: { code: -32601, message: "method not supported by this host: " + m.method } });
      }
    } catch (err) {
      reply({ error: { code: -32603, message: String((err && err.message) || err) } });
    }
  });
})();
</script>
</body>
</html>`;
}
