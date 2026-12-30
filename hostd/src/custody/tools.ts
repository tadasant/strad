import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import type { ExtensionBridge } from "../browser/bridge.js";
import { BrowserSession } from "../browser/session.js";
import { clickSelector, HIDDEN_TAB_CLICK } from "../browser/tools.js";
import type { Config } from "../config.js";
import type { Grant } from "../consent/grants.js";
import { defineTool, json, text, type Capability } from "../mcp/tool.js";
import {
  depositRoutePath,
  depositToken,
  gatewayDepositRoutePath,
  isDepositSlug,
  isDepositStoreName,
  isDepositStoreTarget,
  isDepositVariable,
  MAX_DEPOSIT_VALUE_LENGTH,
  parseDepositReceipt,
  storeDepositRoutePath,
} from "./deposit-wire.js";
import { destinationNames, resolveDestination } from "./destinations.js";
import { KEY_COMMENT, KEY_TYPES, mintKeypair } from "./keygen.js";
import {
  type Candidate,
  type CaptureChoice,
  chooseCapture,
} from "./capture-choice.js";
import {
  armCopyTrap,
  CLEAR_CLIPBOARD,
  disarmCopyTrap,
  elementValue,
  readCopyTrap,
  SNAPSHOT_CANDIDATES,
} from "./page-scripts.js";
import { shapeOf, type Vault } from "./vault.js";

const P = {
  tab_id:
    'A tab_id from list_tabs (here or on the browser server), e.g. "8F2C1A…".',
  click_selector:
    'A CSS selector for the button that makes the credential appear, e.g. "button#generate-token". Omit it when the credential is already on the page.',
  capture_selector:
    'A CSS selector for the element that will HOLD the credential, e.g. "#new-token" or "input[readonly]". Omit it to let custody find the one new credential-shaped value the click produced.',
  wait_seconds:
    "How long to wait for the credential to appear after the click. Default 10.",
  label:
    'A short note for yourself about what this is, e.g. "Linear API key, read scope". Never the value.',
  handle:
    'A handle from click_and_capture, capture_download or generate_keypair, e.g. "h_3kd9…".',
  slug: 'The strad server slug the secret is for, e.g. "linear". Lowercase, dashes. Omit it when gateway is true.',
  variable:
    'The environment-variable name the server reads it as, e.g. "LINEAR_API_KEY".',
  store:
    'A deposit store that strad declares, by name, e.g. "zimmer-production" — another system\'s parameter store or a Secret Manager project, reached through that strad. Pass target with it, and neither slug, variable nor gateway.',
  target:
    'Where in that store, exactly as the approved list names it: a full parameter path for a parameter store, e.g. "/zimmer/production/secrets/static/TRANSCRIPT_STORAGE_BUCKET", or a secret id for Secret Manager, e.g. "app-otel-ingest-token".',
  replace:
    "true ONLY when the owner's approved list explicitly says to REPLACE (add a new version to) an existing value at this exact store and target. Store deposits only, and only where strad's entry for the store allows it. Omit it otherwise: without it an existing value is refused (exists) and left alone.",
  gateway:
    "true to deposit into strad's GATEWAY namespace instead of a slug's — for a bundle's tailnet key (e.g. STRAD_TAILNET_OAUTH_CLIENT_SECRET) or the state store's STRAD_STATE_GCS_BUCKET, STRAD_STATE_GCS_CLIENT_EMAIL and STRAD_STATE_GCS_PRIVATE_KEY. Any name strad does not refuse for its own sake (its boot keys, process-control names), narrowed to deposit.gatewayVariables when strad lists any for this machine. Omit slug when true.",
  json_field:
    'For a handle of kind "json" only: deposit ONE top-level string field of it instead of the whole document, e.g. "private_key" of a service-account key. The field is read here; its value is never returned. The handle stays held afterwards, so another field can be deposited from it — discard it when done.',
} as const;

const POLL_MS = 250;
/** What list_tabs shows for a tainted tab's title and URL. */
const TAINTED = "(tainted — hidden until release_tab)";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * How long the set of new strings must hold still before a diff capture
 * decides. A dialog and the list behind it do not render in one frame, and
 * the first new string to appear is often the list's masked preview.
 */
const SETTLE_MS = 1_000;

/** Why a capture's click did not happen. Nothing was clicked, so nothing was captured. */
function notClicked(reason: "no-match" | "hidden", selector: string): string {
  return reason === "hidden"
    ? `${HIDDEN_TAB_CLICK} Nothing was captured.`
    : `No element matches ${JSON.stringify(selector)}. Nothing was clicked or captured.`;
}

/**
 * Overwrite the clipboard with nothing through the page, under focus
 * emulation for that one write: a background tab's document is not focused,
 * and Chrome refuses it a clipboard write otherwise. True when it was written.
 */
async function clearClipboard(
  s: BrowserSession,
  tabId: string,
): Promise<boolean> {
  const emulating = await s
    .send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true })
    .then(
      () => true,
      () => false,
    );
  try {
    // An isolated world: the page's own patches to the clipboard API are not
    // in it. A route that cannot make one falls back to the page's world.
    const contextId = await s
      .send<{ frameTree: { frame: { id: string } } }>(
        tabId,
        "Page.getFrameTree",
      )
      .then((t) =>
        s.send<{ executionContextId: number }>(
          tabId,
          "Page.createIsolatedWorld",
          { frameId: t.frameTree.frame.id, worldName: "strad-custody-clear" },
        ),
      )
      .then(
        (w) => w.executionContextId,
        () => undefined,
      );
    if (contextId === undefined)
      return (
        (await s
          .evaluate<boolean>(tabId, CLEAR_CLIPBOARD)
          .catch(() => false)) === true
      );
    const res = await s
      .send<{ result: { value?: unknown } }>(tabId, "Runtime.evaluate", {
        expression: CLEAR_CLIPBOARD,
        contextId,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      })
      .catch(() => undefined);
    return res?.result.value === true;
  } finally {
    if (emulating)
      await s
        .send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: false })
        .catch(() => {});
  }
}

/** What a refusal says about the clearing write `clearClipboard` made. */
function clearedNote(cleared: boolean): string {
  return cleared
    ? "The clipboard was cleared (overwritten with an empty string), in case the page wrote to it some way the trap cannot see."
    : "The clipboard could NOT be cleared (the page would not let it be written): if the page may have copied the key, clear the clipboard on the Mac before you release the tab.";
}

/** Where Chrome saves downloads. */
function downloadsDir(config: Config): string {
  return config.custody.downloadsDir ?? join(homedir(), "Downloads");
}

/** Names in a directory a finished download could have. */
function settledFiles(dir: string): Map<string, number> {
  const out = new Map<string, number>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name.startsWith(".")) continue;
    if (/\.(crdownload|download|part|tmp)$/i.test(name)) continue;
    try {
      const st = statSync(join(dir, name));
      if (st.isFile()) out.set(name, st.mtimeMs);
    } catch {
      // gone between the listing and the stat
    }
  }
  return out;
}

/**
 * One top-level string field of a held JSON document, for `deposit`'s
 * `json_field`. The refusal never quotes the value or any part of it — only
 * the field's name and the document's top-level keys, which the handle's
 * shape already shows.
 */
export function jsonField(
  held: string,
  field: string,
): { ok: true; value: string } | { ok: false; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(held.trim());
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return {
      ok: false,
      message: `json_field is for a handle of kind "json", and this handle is not a JSON object.`,
    };
  const doc = parsed as Record<string, unknown>;
  const value = Object.prototype.hasOwnProperty.call(doc, field)
    ? doc[field]
    : undefined;
  if (typeof value !== "string" || value.trim() === "")
    return {
      ok: false,
      message: `The JSON handle has no non-empty string field ${JSON.stringify(field)} (its top-level keys: ${Object.keys(doc).join(", ") || "none"}).`,
    };
  return { ok: true, value };
}

/**
 * strad-hostd's custody server: capture a credential into a handle, deposit
 * the handle into strad. See docs/servers/hostd-custody.md.
 *
 * Nothing any tool here returns contains a captured value, and every result
 * passes the egress filter anyway (src/mcp/server.ts). The vault is shared
 * with the other servers, which is how they know to refuse while it is live.
 */
export function custodyCapability(
  config: Config,
  vault: Vault,
  bridge?: ExtensionBridge,
  /**
   * Why a capture may not start right now — the daemon passes "a shell
   * command is running", since a command started before the hold runs
   * through it. Undefined when nothing is in the way.
   */
  busy: () => string | undefined = () => undefined,
): Capability {
  const sessions = new Map<string, BrowserSession>();

  /**
   * This grant's browser session, and — once per grant — what its end does:
   * every tab it tainted is blanked, so the secret is no longer on screen when
   * the other servers stop refusing, and every handle it holds is dropped.
   */
  const sessionFor = (grant: Grant): BrowserSession => {
    const existing = sessions.get(grant.id);
    if (existing) return existing;
    const session = new BrowserSession(config, bridge);
    sessions.set(grant.id, session);
    grant.signal.addEventListener(
      "abort",
      () => {
        sessions.delete(grant.id);
        vault.endGrant(grant.id);
        void (async () => {
          for (const tab of vault.taintedBy(grant.id)) {
            const blanked = await session
              .send(
                tab,
                "Page.navigate",
                { url: "about:blank" },
                { timeoutMs: 5000 },
              )
              .then(() => true)
              .catch(() => false);
            // A tab that could not be blanked keeps its taint while it still
            // exists — the secret may still be on it — and any custody grant
            // can release_tab it. A tab that is gone took the secret with it.
            const gone =
              !blanked &&
              !(await session
                .tabs()
                .then((ts) => ts.some((t) => t.tab_id === tab))
                .catch(() => true));
            if (blanked || gone) vault.untaint(tab);
          }
          session.close();
        })();
      },
      { once: true },
    );
    return session;
  };

  const origin = (s: BrowserSession, tab: string) =>
    s.evaluate<string>(tab, "location.origin").catch(() => "unknown");

  const listTabs = defineTool({
    name: "list_tabs",
    description: `List the tabs open in the owner's Chrome, and which ones custody has tainted.

**Returns:** {"tabs":[{"tab_id":"8F2C…","title":"API keys","url":"https://linear.app/settings/api","tainted":false}]}
tainted is true for a tab a capture ran in: the secret may still be on it, so the other servers refuse to read it until you release_tab it.

**Use cases:**
- Find the tab you navigated to the provider's token page with the browser server
- Check which tabs still need release_tab before you end control`,
    schema: z.object({}),
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "List Chrome tabs", readOnlyHint: true },
    handler: async (_a, { grant }) => {
      const tabs = await sessionFor(grant).tabs();
      return json({
        tabs: tabs.map((t) => ({
          tab_id: t.tab_id,
          // A tainted tab's page wrote its own title and URL, and nothing is
          // held yet when a capture found nothing to keep — so the egress
          // filter has no value to match them against. Withhold them.
          title: vault.isTainted(t.tab_id) ? TAINTED : t.title,
          url: vault.isTainted(t.tab_id) ? TAINTED : t.url,
          tainted: vault.isTainted(t.tab_id),
        })),
      });
    },
  });

  const clickAndCapture = defineTool({
    name: "click_and_capture",
    description: `Click the button that reveals a credential and capture it in ONE step, so it is never on a page you can read. The value stays on this machine behind a handle; you get the handle and its shape, never the value.

The tab is TAINTED from the start of this call: until you release_tab it (or end control here), the browser server will not read any tab, and the shell and computer-use servers on this machine refuse every call.

How the value is found:
- capture_selector given: that element's value (an input's value, a copy button's data-clipboard-text, else its text), once it is non-empty and has changed.
- omitted: the ONE credential-shaped string (16+ characters, letters and digits, no spaces) that was not on the page before the click, read from text, input and textarea values and copy buttons, once the page has held still for a second. A masked preview (an ellipsis or mask characters, e.g. a key list's "sk-…abc...xyz" row) is never kept. If several values appear — even one inside another, like a key and a snippet quoting it — nothing is kept and their selectors are returned: call again with no click_selector and one of them as capture_selector. If only a masked preview appears, nothing is kept and you are told so: when the page's Copy button is the only route to the full value, use capture_copy.
- A value that was already on the page before the click is never kept, and neither is a masked one.

**Returns:** {"handle":"h_3kd9…","shape":{"length":73,"kind":"token","prefix":"sk-or-v1-"},"expires_at":"…","tab_tainted":true}
shape.kind is "token", "json", "pem" or "text". prefix is the longest known one. suspect_truncated (with expected_min_length) means the value is shorter than that provider issues: probably a display copy — discard it and capture the full value. Check length and prefix against what the provider issues before you deposit.

**Use cases:**
- "Generate new token" on a provider's settings page, with the token shown once
- Capturing a token that is already displayed (no click_selector)`,
    schema: z.object({
      tab_id: z.string().min(1),
      click_selector: z.string().min(1).optional(),
      capture_selector: z.string().min(1).optional(),
      wait_seconds: z.number().int().min(1).max(60).default(10),
      label: z.string().max(120).optional(),
    }),
    inputSchema: {
      type: "object",
      properties: {
        tab_id: { type: "string", description: P.tab_id },
        click_selector: { type: "string", description: P.click_selector },
        capture_selector: { type: "string", description: P.capture_selector },
        wait_seconds: {
          type: "integer",
          description: P.wait_seconds,
          default: 10,
        },
        label: { type: "string", description: P.label },
      },
      required: ["tab_id"],
    },
    annotations: {
      title: "Click and capture a credential",
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    },
    summarize: (a) =>
      `click_and_capture: click ${a.click_selector ?? "(none)"}, capture ${a.capture_selector ?? "(diff)"}`,
    handler: async (a, { grant }) => {
      if (!a.click_selector && !a.capture_selector)
        return text(
          "Give click_selector, capture_selector, or both. Nothing ran.",
          true,
        );
      const blocked = busy();
      if (blocked)
        return text(`Not now: ${blocked}. Nothing was clicked.`, true);
      const s = sessionFor(grant);
      const wasTainted = vault.isTainted(a.tab_id);
      const done = vault.beginCapture();
      // Tainted BEFORE the click: there is never a moment where the secret is
      // on a page the other servers would read.
      vault.taint(a.tab_id, grant.id);
      try {
        const before = a.capture_selector
          ? await s.evaluate<string | null>(
              a.tab_id,
              elementValue(a.capture_selector),
            )
          : null;
        // What was on the page before the click is not the new credential,
        // in either mode: a key list's previews, an older key's display.
        const beforeTokens = a.click_selector
          ? new Set(
              (
                await s.evaluate<Candidate[]>(a.tab_id, SNAPSHOT_CANDIDATES)
              ).map((c) => c.token),
            )
          : new Set<string>();
        if (a.click_selector) {
          const clicked = await clickSelector(s, a.tab_id, a.click_selector);
          if (!clicked.clicked) {
            // Nothing was clicked, so the page is as readable as it was.
            if (!wasTainted) vault.untaint(a.tab_id);
            return text(notClicked(clicked.reason, a.click_selector), true);
          }
        }

        const deadline = Date.now() + a.wait_seconds * 1000;
        let value: string | undefined;
        let choice: CaptureChoice = { kind: "none" };
        let fresh: Candidate[] = [];
        // A short wait still gets a settle, just a shorter one.
        const settleMs = Math.min(SETTLE_MS, (a.wait_seconds * 1000) / 4);
        let seen = "";
        let stableSince = 0;
        while (Date.now() < deadline) {
          await sleep(POLL_MS);
          if (a.capture_selector) {
            const now = await s
              .evaluate<string | null>(
                a.tab_id,
                elementValue(a.capture_selector),
              )
              .catch(() => null);
            if (now && (!a.click_selector || now !== before)) {
              value = now.trim();
              break;
            }
          } else {
            const now = (
              await s
                .evaluate<Candidate[]>(a.tab_id, SNAPSHOT_CANDIDATES)
                .catch(() => [] as Candidate[])
            ).filter((c) => !beforeTokens.has(c.token));
            const key = now
              .map((c) => c.token)
              .sort()
              .join("\n");
            if (key !== seen) {
              seen = key;
              stableSince = Date.now();
              fresh = now;
              choice = chooseCapture(fresh);
              continue;
            }
            // Held still for the settle: decide — unless all that appeared
            // is a masked preview, in which case the real value may still
            // come. At the deadline the last set seen decides, settled or not.
            if (
              (choice.kind === "one" || choice.kind === "several") &&
              Date.now() - stableSince >= settleMs
            )
              break;
          }
        }
        if (!a.capture_selector && choice.kind === "one")
          value = choice.candidate.token;

        if (!a.capture_selector && choice.kind === "several") {
          const several = choice.candidates;
          return text(
            JSON.stringify(
              {
                captured: false,
                reason: `${several.length} new credential-shaped values appeared; nothing was kept. Call click_and_capture again with NO click_selector and the right capture_selector.`,
                candidates: several.slice(0, 20).map((c) => ({
                  // None of these values is held, so the filter cannot catch
                  // one: a selector the page built out of ANY new string (an
                  // id that IS the token) is withheld here instead. Null too
                  // for one inside a shadow root, which no selector reaches.
                  capture_selector:
                    c.selector === null ||
                    fresh.some((o) => c.selector!.includes(o.token))
                      ? null
                      : c.selector,
                  shape: shapeOf(c.token),
                })),
                tab_tainted: true,
              },
              null,
              2,
            ),
            true,
          );
        }
        if (!a.capture_selector && choice.kind === "masked") {
          return text(
            JSON.stringify(
              {
                captured: false,
                reason: `Only a MASKED display of a key appeared (${choice.candidates.length} value(s) with an ellipsis or mask characters) within ${a.wait_seconds}s — the provider's preview, not the key. Nothing was kept. The full key is somewhere this diff cannot read, or not shown yet: find the element that holds it (a read-only input, a code block, a copy button's data-clipboard-text) and call click_and_capture again with NO click_selector and that capture_selector, or click a reveal button first. If the page gives the full key ONLY through a Copy button, call capture_copy with that button's selector instead.`,
                masked: choice.candidates
                  .slice(0, 5)
                  .map((c) => ({ shape: shapeOf(c.token) })),
                tab_tainted: true,
              },
              null,
              2,
            ),
            true,
          );
        }
        if (!value) {
          return text(
            `No credential appeared within ${a.wait_seconds}s${a.capture_selector ? ` in ${JSON.stringify(a.capture_selector)}` : ""}. Nothing was kept. The tab stays tainted: release_tab it before reading it again.`,
            true,
          );
        }
        if (beforeTokens.has(value))
          return text(
            `${JSON.stringify(a.capture_selector)} holds a value that was already on the page before the click, so it is not the credential the click produced. Nothing was kept. The tab stays tainted: release_tab it before reading it again.`,
            true,
          );
        const shape = shapeOf(value);
        if (shape.looks_masked)
          return text(
            JSON.stringify(
              {
                captured: false,
                reason: `${JSON.stringify(a.capture_selector)} holds a MASKED display of a key (an ellipsis or mask characters), not the key. Nothing was kept. Point capture_selector at the element that holds the full value — a read-only input, a code block, a copy button's data-clipboard-text — or click its reveal button first. If the page gives the full key ONLY through a Copy button, call capture_copy with that button's selector instead.`,
                shape,
                tab_tainted: true,
              },
              null,
              2,
            ),
            true,
          );
        const source = `page ${await origin(s, a.tab_id)}`;
        // The grant ended while this ran: its handles were already dropped,
        // and one held now would outlive it with nothing able to deposit it.
        // Checked with no await between it and the hold.
        if (grant.signal.aborted)
          return text(
            "The grant ended during the capture. Nothing was kept.",
            true,
          );
        const held = vault.hold(grant.id, value, { label: a.label, source });
        return json({
          handle: held.handle,
          shape: held.shape,
          expires_at: new Date(held.expiresAt).toISOString(),
          tab_tainted: true,
        });
      } finally {
        done();
      }
    },
  });

  const captureCopy = defineTool({
    name: "capture_copy",
    description: `Click a page's COPY button and capture what it copies, for a provider that shows only a masked preview of a new key and gives the full value through "Copy" alone. The value goes into a handle on this machine; you get the handle and its shape, never the value. It never reaches the Mac's clipboard either.

Custody arms a trap in the page just before its own click: the page's calls to navigator.clipboard.writeText, navigator.clipboard.write (text/plain) and document.execCommand("copy") are recorded instead of written, and only a copy made AFTER a trusted click that reached copy_selector counts. The system clipboard is never read, so whatever was on it before is never taken; after a capture it is left as it was. When a copy may have gone past the trap (the page copied nothing the trap saw, or navigated away), the clipboard is overwritten with an empty string instead, and the result says whether that worked. The tab is tainted as with click_and_capture.

Refuses, keeping nothing, when: the click did not reach the element (something covers it, e.g. a password manager's overlay), the page copied nothing, it copied several different values, or what it copied is a masked preview. A refusal says what to try next.

**Returns:** {"handle":"h_3kd9…","shape":{"length":73,"kind":"token","prefix":"sk-or-v1-"},"expires_at":"…","tab_tainted":true,"clipboard":"untouched"}
Check length and prefix against what the provider issues before you deposit.

**Use cases:**
- A provider's "key created" dialog that shows "sk-or-v1-abc…xyz" and a Copy button, and no element holding the full key
- Any credential a page hands out only through its Copy button`,
    schema: z.object({
      tab_id: z.string().min(1),
      copy_selector: z.string().min(1),
      wait_seconds: z.number().int().min(1).max(60).default(10),
      label: z.string().max(120).optional(),
    }),
    inputSchema: {
      type: "object",
      properties: {
        tab_id: { type: "string", description: P.tab_id },
        copy_selector: {
          type: "string",
          description:
            'A CSS selector for the page\'s own Copy button for the credential, e.g. "[role=dialog] button[aria-label=\\"Copy\\"]". Use the browser server\'s read_page elements view to find it; do not click it there.',
        },
        wait_seconds: {
          type: "integer",
          description:
            "How long to wait for the page to copy after the click. Default 10.",
          default: 10,
        },
        label: { type: "string", description: P.label },
      },
      required: ["tab_id", "copy_selector"],
    },
    annotations: {
      title: "Capture what a Copy button copies",
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    },
    summarize: (a) => `capture_copy: click ${a.copy_selector}`,
    handler: async (a, { grant }) => {
      const blocked = busy();
      if (blocked)
        return text(`Not now: ${blocked}. Nothing was clicked.`, true);
      const s = sessionFor(grant);
      const wasTainted = vault.isTainted(a.tab_id);
      const done = vault.beginCapture();
      vault.taint(a.tab_id, grant.id);
      const key = randomBytes(12).toString("hex");
      let armed = false;
      // Always attempted once armed: a no-op when the page already lost it.
      const disarm = async () => {
        if (!armed) return;
        armed = false;
        await s.evaluate(a.tab_id, disarmCopyTrap(key)).catch(() => undefined);
      };
      // Disarmed first, so a fallback to the page's world is not swallowed.
      const clear = async () => {
        await disarm();
        return clearClipboard(s, a.tab_id);
      };
      try {
        const arm = await s.evaluate<string>(
          a.tab_id,
          armCopyTrap(key, a.copy_selector),
        );
        if (arm !== "armed") {
          if (!wasTainted) vault.untaint(a.tab_id);
          return text(
            arm === "no-match"
              ? notClicked("no-match", a.copy_selector)
              : "Another capture_copy is running on this tab. Nothing was clicked or captured.",
            true,
          );
        }
        armed = true;
        const clicked = await clickSelector(s, a.tab_id, a.copy_selector);
        if (!clicked.clicked) {
          if (!wasTainted) vault.untaint(a.tab_id);
          return text(notClicked(clicked.reason, a.copy_selector), true);
        }

        type Seen = {
          clicked: boolean;
          offTarget: number;
          early: number;
          copies: string[];
        };
        const deadline = Date.now() + a.wait_seconds * 1000;
        const settleMs = Math.min(500, (a.wait_seconds * 1000) / 4);
        let seen: Seen | null = null;
        let gone = false;
        let count = 0;
        let since = 0;
        while (Date.now() < deadline) {
          await sleep(POLL_MS);
          // A failed read (a route hiccup, a page mid-navigation) is not an
          // answer: poll again. Only the trap's own absence means it is gone.
          const read = await s
            .evaluate<Seen | null>(a.tab_id, readCopyTrap(key))
            .then(
              (v) => ({ ok: true as const, v }),
              () => ({ ok: false as const }),
            );
          if (!read.ok) continue;
          seen = read.v;
          if (!seen) {
            gone = true;
            break;
          }
          if (seen.copies.length !== count) {
            count = seen.copies.length;
            since = Date.now();
            continue;
          }
          if (count > 0 && Date.now() - since >= settleMs) break;
        }

        if (gone || !seen) {
          const cleared = await clear();
          return text(
            gone
              ? `The page navigated or reloaded after the click on ${JSON.stringify(a.copy_selector)}, and what it copied went with it. Nothing was kept. ${clearedNote(cleared)} Call capture_copy again on the page the key is shown on. The tab stays tainted: release_tab it before reading it again.`
              : `The page could not be read after the click on ${JSON.stringify(a.copy_selector)} within ${a.wait_seconds}s. Nothing was kept. ${clearedNote(cleared)} The tab stays tainted: release_tab it before reading it again.`,
            true,
          );
        }
        if (!seen.clicked) {
          return text(
            `The click on ${JSON.stringify(a.copy_selector)} did not reach that element: something on top of it took the click${seen.offTarget ? " (a password manager's overlay, a cookie banner, a modal backdrop)" : ""}. Nothing was copied or kept. Close what covers it (the browser server can click its dismiss button), or bring the tab to the front with activate_tab and ask the owner to close it, then call capture_copy again. The tab stays tainted: release_tab it before reading it again.`,
            true,
          );
        }
        const distinct = [...new Set(seen.copies.map((c) => c.trim()))].filter(
          (c) => c !== "",
        );
        if (distinct.length === 0) {
          // The trap saw nothing. A page that kept its own reference to the
          // clipboard API could still have written past it, so the clipboard
          // is overwritten with nothing rather than left possibly holding a
          // secret for the shell to read once the hold lifts.
          const cleared = await clear();
          return text(
            `The click reached ${JSON.stringify(a.copy_selector)}, but the page copied nothing through the clipboard API within ${a.wait_seconds}s${seen.early ? ` (it tried to copy ${seen.early} time(s) BEFORE the click reached the element; those were not kept)` : ""}. Nothing was kept. ${clearedNote(cleared)} Check copy_selector names the credential's own Copy button, try a longer wait_seconds, or, if the page reveals the full key some other way, use click_and_capture. The tab stays tainted: release_tab it before reading it again.`,
            true,
          );
        }
        if (distinct.length > 1)
          return text(
            JSON.stringify(
              {
                captured: false,
                reason: `The page copied ${distinct.length} different values after one click, so which one is the credential is a guess. Nothing was kept, and the trap kept them all off the clipboard.`,
                copies: distinct
                  .slice(0, 5)
                  .map((c) => ({ shape: shapeOf(c) })),
                tab_tainted: true,
              },
              null,
              2,
            ),
            true,
          );
        const value = distinct[0]!;
        const shape = shapeOf(value);
        if (shape.looks_masked)
          return text(
            JSON.stringify(
              {
                captured: false,
                reason: `The Copy button copied a MASKED display of a key (an ellipsis or mask characters), not the key. Nothing was kept. Look for a reveal control or a different Copy button for the full value.`,
                shape,
                tab_tainted: true,
              },
              null,
              2,
            ),
            true,
          );
        const source = `copy ${await origin(s, a.tab_id)}`;
        if (grant.signal.aborted)
          return text(
            "The grant ended during the capture. Nothing was kept.",
            true,
          );
        const held = vault.hold(grant.id, value, { label: a.label, source });
        return json({
          handle: held.handle,
          shape: held.shape,
          expires_at: new Date(held.expiresAt).toISOString(),
          tab_tainted: true,
          clipboard: "untouched",
        });
      } finally {
        await disarm();
        done();
      }
    },
  });

  const captureDownload = defineTool({
    name: "capture_download",
    description: `Click a link or button that DOWNLOADS a credential file (a service-account JSON key, a .pem) and take the file into custody: it is read into a handle and deleted from the Downloads folder. You never see its contents.

While this runs the shell server is refused, so nothing can read the file in the moment between Chrome saving it and custody taking it. The tab is tainted as with click_and_capture.

**Returns:** {"handle":"h_3kd9…","file":"my-project-1a2b3c.json","shape":{"length":2380,"kind":"json","json_keys":["type","project_id","private_key_id","private_key","client_email"],"lines":13},"expires_at":"…","tab_tainted":true}

**Use cases:**
- "Create key → JSON" on a cloud console's service-account page
- Any provider that only offers the credential as a file`,
    schema: z.object({
      tab_id: z.string().min(1),
      click_selector: z.string().min(1),
      wait_seconds: z.number().int().min(1).max(120).default(30),
      label: z.string().max(120).optional(),
    }),
    inputSchema: {
      type: "object",
      properties: {
        tab_id: { type: "string", description: P.tab_id },
        click_selector: {
          type: "string",
          description:
            'A CSS selector for the control that starts the download, e.g. "button#create-key".',
        },
        wait_seconds: {
          type: "integer",
          description: "How long to wait for the file. Default 30.",
          default: 30,
        },
        label: { type: "string", description: P.label },
      },
      required: ["tab_id", "click_selector"],
    },
    annotations: {
      title: "Capture a downloaded credential",
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    },
    summarize: (a) => `capture_download: click ${a.click_selector}`,
    handler: async (a, { grant }) => {
      const blocked = busy();
      if (blocked)
        return text(`Not now: ${blocked}. Nothing was clicked.`, true);
      const s = sessionFor(grant);
      const dir = downloadsDir(config);
      const wasTainted = vault.isTainted(a.tab_id);
      const done = vault.beginCapture();
      vault.taint(a.tab_id, grant.id);
      try {
        const before = settledFiles(dir);
        const started = Date.now();
        const clicked = await clickSelector(s, a.tab_id, a.click_selector);
        if (!clicked.clicked) {
          if (!wasTainted) vault.untaint(a.tab_id);
          return text(notClicked(clicked.reason, a.click_selector), true);
        }
        const deadline = started + a.wait_seconds * 1000;
        let found: string | undefined;
        let lastSize = -1;
        while (Date.now() < deadline) {
          await sleep(POLL_MS);
          if (!found) {
            for (const [name, mtime] of settledFiles(dir)) {
              const prior = before.get(name);
              if (prior === undefined || mtime > prior) {
                found = name;
                break;
              }
            }
            continue;
          }
          // Settled: the same size on two looks in a row.
          const size = statSync(join(dir, found)).size;
          if (size === lastSize) break;
          lastSize = size;
        }
        if (!found)
          return text(
            `No new file appeared in ${dir} within ${a.wait_seconds}s. Nothing was kept. The tab stays tainted: release_tab it before reading it again.`,
            true,
          );
        const path = join(dir, found);
        const bytes = readFileSync(path);
        // A file this call downloaded and cannot keep is still deleted: it may
        // be a credential (a .p12, an oversized bundle), and the moment the
        // hold lifts the shell server could read it where it lies.
        const reject = (why: string) => {
          bytes.fill(0);
          unlinkSync(path);
          return text(
            `${found} ${why}. It was NOT captured, and it was deleted from ${dir}. Revoke it at its provider if it was a credential.`,
            true,
          );
        };
        if (bytes.length > MAX_DEPOSIT_VALUE_LENGTH)
          return reject(
            `is ${bytes.length} bytes, more than a credential strad stores (${MAX_DEPOSIT_VALUE_LENGTH})`,
          );
        const value = bytes.toString("utf8");
        if (value.includes("\u0000") || value.includes("\uFFFD"))
          return reject(
            "is not text, so it is not a credential strad can store",
          );
        // The grant ended while this ran: its handles were already dropped,
        // and one held now would outlive it with nothing able to deposit it.
        if (grant.signal.aborted)
          return text(
            "The grant ended during the capture. Nothing was kept.",
            true,
          );
        const held = vault.hold(grant.id, value, {
          label: a.label,
          source: `download ${found}`,
        });
        bytes.fill(0);
        unlinkSync(path);
        return json({
          handle: held.handle,
          file: found,
          shape: held.shape,
          expires_at: new Date(held.expiresAt).toISOString(),
          tab_tainted: true,
        });
      } finally {
        done();
      }
    },
  });

  const releaseTab = defineTool({
    name: "release_tab",
    description: `Blank a tainted tab (navigate it to about:blank) and lift its taint, so the other servers may read tabs again once no handle is held. Do this as soon as the credential is captured.

**Returns:** {"released":"8F2C…"}

**Use cases:**
- After click_and_capture or capture_download, once the handle is safe
- Clearing a tab tainted by a capture that found nothing`,
    schema: z.object({ tab_id: z.string().min(1) }),
    inputSchema: {
      type: "object",
      properties: { tab_id: { type: "string", description: P.tab_id } },
      required: ["tab_id"],
    },
    annotations: {
      title: "Release a tainted tab",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    },
    summarize: (a) => `release_tab: ${a.tab_id}`,
    handler: async (a, { grant }) => {
      await sessionFor(grant).send(a.tab_id, "Page.navigate", {
        url: "about:blank",
      });
      vault.untaint(a.tab_id);
      return json({ released: a.tab_id });
    },
  });

  const generateKeypair = defineTool({
    name: "generate_keypair",
    description: `Generate an SSH keypair INSIDE custody. The private key goes straight into a handle, exactly like a captured credential; you get the handle and the PUBLIC key, never the private one.

Use it when strad needs a key it will log in WITH and the matching public half has to be installed somewhere else (an authorized_keys file, a CI variable). Deposit the handle with deposit, put the public key where it belongs, and nothing ever had to show the private key on a page.

The handle is held like any other: while it is held the shell and computer-use servers on this machine refuse every call, it expires, it ends with this grant, discard_handle drops it, and a private key that shows up in any result or argument burns it. Not while a shell command is running, for the same reason as a capture. No tab is involved.

**Returns:** {"handle":"h_3kd9…","shape":{"length":411,"kind":"pem","lines":7},"expires_at":"…","key_type":"ed25519","public_key":"ssh-ed25519 AAAAC3Nza… strad ssh-example","fingerprint":"SHA256:mdqX4Rnp…"}
public_key is one authorized_keys line. The private key is OpenSSH format, unencrypted, the form ssh-keygen -t ed25519 -N '' writes.

**Use cases:**
- An SSH login key for a strad ssh slug: generate, deposit as SSH_PRIVATE_KEY, install public_key on the host
- Any deploy key whose private half only strad should hold`,
    schema: z.object({
      key_type: z.enum(KEY_TYPES).default("ed25519"),
      comment: z.string().regex(KEY_COMMENT),
      label: z.string().max(120).optional(),
    }),
    inputSchema: {
      type: "object",
      properties: {
        key_type: {
          type: "string",
          enum: [...KEY_TYPES],
          default: "ed25519",
          description: 'The key algorithm. Only "ed25519".',
        },
        comment: {
          type: "string",
          description:
            'The comment on the public key line, e.g. "strad ssh-example-staging". Printable ASCII, up to 120 characters, no leading or trailing space. It is public.',
        },
        label: { type: "string", description: P.label },
      },
      required: ["comment"],
    },
    annotations: {
      title: "Generate an SSH keypair into custody",
      readOnlyHint: false,
      destructiveHint: false,
    },
    summarize: (a) =>
      `generate_keypair: ${a.key_type} ${JSON.stringify(a.comment.slice(0, 120))}`,
    handler: async (a, { grant }) => {
      const blocked = busy();
      if (blocked)
        return text(`Not now: ${blocked}. No key was generated.`, true);
      // Binds this grant's end to the vault (its handles drop with it). A
      // BrowserSession connects lazily, so no tab or Chrome is touched.
      sessionFor(grant);
      if (grant.signal.aborted)
        return text("The grant has ended. No key was generated.", true);
      const minted = mintKeypair(a.key_type, a.comment);
      const held = vault.hold(grant.id, minted.privateKey, {
        label: a.label,
        source: `generated ${a.key_type} keypair ${minted.fingerprint}`,
      });
      return json({
        handle: held.handle,
        shape: held.shape,
        expires_at: new Date(held.expiresAt).toISOString(),
        key_type: a.key_type,
        public_key: minted.publicKey,
        fingerprint: minted.fingerprint,
      });
    },
  });

  const listHandles = defineTool({
    name: "list_handles",
    description: `List this grant's handles: held, and recently ended (deposited, discarded, burned, expired). Shapes and destinations only, never values.

**Returns:** {"handles":[{"handle":"h_3kd9…","state":"held","label":"Linear API key","source":"page https://linear.app","shape":{"length":48,"kind":"token","prefix":"lin_api_"},"created_at":"…","expires_at":"…"},{"handle":"h_9xx…","state":"deposited","destination":"default","path":"/strad/prod/mcp/linear/static/LINEAR_API_KEY","version":"v1"}]}

**Use cases:**
- Check what is still held before ending control
- Confirm where a deposit went`,
    schema: z.object({}),
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "List handles", readOnlyHint: true },
    handler: async (_a, { grant }) => json({ handles: vault.list(grant.id) }),
  });

  const discardHandle = defineTool({
    name: "discard_handle",
    description: `Drop a held secret without depositing it. Its bytes are zeroed.

**Returns:** {"discarded":true}

**Use cases:**
- The shape shows the wrong thing was captured
- The deposit is not wanted after all (revoke the credential at its provider too)`,
    schema: z.object({ handle: z.string().min(1) }),
    inputSchema: {
      type: "object",
      properties: { handle: { type: "string", description: P.handle } },
      required: ["handle"],
    },
    annotations: {
      title: "Discard a handle",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    },
    summarize: (a) => `discard_handle: ${a.handle}`,
    handler: async (a, { grant }) => {
      const mine = vault.owns(a.handle, grant.id);
      return json({
        discarded: mine ? vault.end(a.handle, "discarded") : false,
      });
    },
  });

  const names = destinationNames(config);
  const named = names
    .slice(1)
    .map((name) => [name, config.custody.destinations[name]!] as const);
  const destinationList = [
    `- "${config.custody.stradName}" (the default, used when destination is omitted)${config.custody.stradUrl ? `: ${new URL(config.custody.stradUrl).host}` : ": not set up on this machine"}`,
    ...named.map(
      ([name, d]) =>
        `- "${name}": ${d.title ? `${d.title}, ` : ""}${new URL(d.url).host}`,
    ),
  ].join("\n");

  const deposit = defineTool({
    name: "deposit",
    description: `Send a held secret to a strad deployment, which stores it as a NEW secret parameter at /strad/<env>/mcp/<slug>/static/<VARIABLE>. The value goes from this machine to that strad directly; you get back where it went.

With gateway: true and no slug, it goes to /strad/<env>/gateway/static/<VARIABLE> instead. That is the namespace every slug's \${NAME} falls back to: a bundle's tailnet key (e.g. STRAD_TAILNET_OAUTH_CLIENT_SECRET), the state store's three (STRAD_STATE_GCS_BUCKET, STRAD_STATE_GCS_CLIENT_EMAIL, STRAD_STATE_GCS_PRIVATE_KEY), or any other shared name. strad refuses (not_permitted) its own boot keys (STRAD_TOKENS and the like), process-control names (NODE_OPTIONS, PATH, *_PROXY), switches (*_ALLOW_WRITE and the like) and a name a local-tunnel machine reads or a server steers with (a url, a token URL) — and any name not on deposit.gatewayVariables when strad lists that, or lists deposit.into without it, for this machine.

With json_field, a handle of kind "json" (e.g. a downloaded service-account key) deposits only that top-level string field — json_field "private_key" with variable STRAD_STATE_GCS_PRIVATE_KEY, json_field "client_email" with STRAD_STATE_GCS_CLIENT_EMAIL. The field is pulled out here, on this machine; strad receives only it, and nothing returns it. A handle that is not a JSON object, or has no non-empty string under that name, is refused and nothing is sent. Unlike a whole-handle deposit, the handle stays HELD after a json_field deposit (the result says "handle_held": true), so a second field can go from the same capture; discard_handle it when you are done.

With store and target (and no slug, variable or gateway), it goes into a store OUTSIDE strad's own namespaces that this strad writes for its owner — another system's parameter store (e.g. Zimmer's) or a Secret Manager project (e.g. a deploy workflow's), written the way that store's reader reads it. Only stores strad declares (and only those its deposit.stores lists, when strad lists that or deposit.into for this machine), and only under the prefixes strad's entry for the store allows; anything else is not_permitted. These are create-only too, unless you pass replace: true — which you may do only when the approved list explicitly says to replace that exact target — and strad's entry for the store allows it and strad lists that store in this machine's deposit.stores.

Where it can go is fixed by this machine's own config, by NAME — there is no URL argument:
${destinationList}
Name the strad the approved list names. Omit destination for the default.

Create-only: if that name already exists for the slug — in its static/ or oauth/ namespace, or resolved from the gateway — strad refuses with "exists" and the handle stays held; a human rotates existing credentials in strad's console. strad also refuses (not_permitted) a name in the slug's url or token URL, a process-control name such as NODE_OPTIONS or HTTPS_PROXY, a switch such as *_ALLOW_WRITE or *_ENABLED_TOOLS, a SLUG__NAME, a local-tunnel machine's slug, and, on a params: true slug, a name some server on its bundle already sets in env:. It only ever writes the slug's static/ namespace (or, with gateway: true, the named gateway name) and never reads anything back.

**Returns:** {"deposited":true,"destination":"${config.custody.stradName}","path":"/strad/prod/mcp/linear/static/LINEAR_API_KEY","version":"v1"}
A store deposit also returns "store", and on a replace "replaced":true and, for a parameter store, "value_version" — the parameter keeps its version and timestamp, and value_version is the new version of its value. The handle ends on success. Confirm a create by the returned path and version, or a metadata listing (list_parameters shows the parameter and its timestamp); confirm a replace by replaced and value_version. Never by reading the value.

**On refusal** the error names strad's reason: exists, not_permitted (this machine may not deposit into that slug), unauthorized (that strad does not accept this machine's deposit key for it), bad_target, store_unavailable, write_failed. An unknown destination is refused here and nothing is sent.

**Use cases:**
- The last step for each secret the owner approved: capture, check the shape, deposit
- The same, into another organisation's strad the approved list names
- A bundle's tailnet OAuth client secret, with gateway: true
- A strad's state store from one downloaded service-account key: private_key and client_email, each with json_field and gateway: true
- A secret another system reads from its own store (Zimmer's, a deploy workflow's), with store and target`,
    schema: z.object({
      handle: z.string().min(1),
      slug: z.string().min(1).optional(),
      variable: z.string().min(1).optional(),
      gateway: z.boolean().optional(),
      store: z.string().min(1).optional(),
      target: z.string().min(1).optional(),
      replace: z.boolean().optional(),
      json_field: z
        .string()
        .regex(/^[A-Za-z0-9_.-]{1,64}$/, "json_field must be a JSON key name")
        .optional(),
      destination: z.string().min(1).optional(),
    }),
    inputSchema: {
      type: "object",
      properties: {
        handle: { type: "string", description: P.handle },
        slug: { type: "string", description: P.slug },
        variable: { type: "string", description: P.variable },
        gateway: { type: "boolean", description: P.gateway },
        store: { type: "string", description: P.store },
        target: { type: "string", description: P.target },
        replace: { type: "boolean", description: P.replace },
        json_field: { type: "string", description: P.json_field },
        destination: {
          type: "string",
          enum: names,
          description: `Which strad to deposit into, by name. Omit it for the default, "${config.custody.stradName}".`,
        },
      },
      required: ["handle"],
    },
    annotations: {
      title: "Deposit a secret into strad",
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    summarize: (a) =>
      a.store !== undefined
        ? `deposit: ${a.handle}${a.json_field ? `.${a.json_field}` : ""} → ${a.destination ?? config.custody.stradName}:store ${a.store} ${a.target}${a.replace ? " (replace)" : ""}`
        : `deposit: ${a.handle}${a.json_field ? `.${a.json_field}` : ""} → ${a.destination ?? config.custody.stradName}:${a.gateway ? "gateway" : a.slug}/${a.variable}`,
    handler: async (a, { grant }) => {
      let route: string;
      if (a.store !== undefined || a.target !== undefined) {
        if (
          a.store === undefined ||
          a.target === undefined ||
          a.slug !== undefined ||
          a.variable !== undefined ||
          a.gateway !== undefined
        )
          return text(
            "A store deposit takes store AND target, and none of slug, variable or gateway. Nothing was sent.",
            true,
          );
        if (!isDepositStoreName(a.store) || !isDepositStoreTarget(a.target))
          return text(
            "store must be a deposit store's name (lowercase, single dashes) and target a parameter path or a secret id (letters, digits, _ and -, separated by /). Nothing was sent.",
            true,
          );
        route = storeDepositRoutePath(a.store, a.target);
      } else {
        if (a.replace !== undefined)
          return text(
            "replace is for a store deposit only; strad's own namespaces are create-only. Nothing was sent.",
            true,
          );
        if (a.variable === undefined)
          return text(
            "variable is required unless this is a store deposit. Nothing was sent.",
            true,
          );
        const variable = a.variable;
        if (a.gateway === true && a.slug !== undefined)
          return text(
            "Pass slug OR gateway: true, not both: a gateway deposit has no slug. Nothing was sent.",
            true,
          );
        if (a.gateway !== true && a.slug === undefined)
          return text(
            "slug is required unless gateway is true. Nothing was sent.",
            true,
          );
        if (a.slug === undefined && !isDepositVariable(variable))
          return text(
            "variable must be an environment-variable name. Nothing was sent.",
            true,
          );
        if (
          (a.slug !== undefined && !isDepositSlug(a.slug)) ||
          !isDepositVariable(variable)
        )
          return text(
            "slug must be a strad slug (lowercase, single dashes) and variable an environment-variable name. Nothing was sent.",
            true,
          );
        route =
          a.slug === undefined
            ? gatewayDepositRoutePath(variable)
            : depositRoutePath(a.slug, variable);
      }
      const found = resolveDestination(config, a.destination);
      if (!found.ok)
        return text(
          `${found.message} Nothing was sent; the handle is still held.`,
          true,
        );
      const dest = found.destination;
      const held = vault.reveal(a.handle, grant.id);
      if (held === undefined)
        return text(
          `No held handle ${JSON.stringify(a.handle)} on this grant. It expired, ended, or was captured under another grant; list_handles shows which.`,
          true,
        );
      let value = held;
      if (a.json_field !== undefined) {
        const field = jsonField(held, a.json_field);
        if (!field.ok)
          return text(
            `${field.message} Nothing was sent; the handle is still held.`,
            true,
          );
        value = field.value;
      }
      let res: Response;
      try {
        res = await fetch(new URL(route, dest.url), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${depositToken(dest.key)}`,
          },
          body: JSON.stringify(
            a.replace === true ? { value, replace: true } : { value },
          ),
          signal: AbortSignal.any([grant.signal, AbortSignal.timeout(20_000)]),
          redirect: "error",
        });
      } catch (err) {
        return text(
          `Could not reach strad "${dest.name}" at ${new URL(dest.url).origin}: ${(err as Error).message}. The handle is still held; try again.`,
          true,
        );
      }
      const body = (await res.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      const receipt = res.status === 201 ? parseDepositReceipt(body) : null;
      if (!receipt) {
        const reason = typeof body?.error === "string" ? body.error : "unknown";
        const message =
          typeof body?.message === "string" ? ` — ${body.message}` : "";
        return text(
          `strad "${dest.name}" refused the deposit (${res.status} ${reason})${message}. The handle is still held.`,
          true,
        );
      }
      // A field leaves the rest of the document held: a service-account key
      // is usually two deposits (private_key, client_email), and ending the
      // handle on the first would mean minting a second key for the other.
      if (a.json_field === undefined)
        vault.end(a.handle, "deposited", {
          destination: dest.name,
          path: receipt.path,
          version: receipt.version,
        });
      else vault.watchPart(a.handle, grant.id, value);
      return json({
        deposited: true,
        destination: dest.name,
        ...(a.json_field !== undefined
          ? { json_field: a.json_field, handle_held: true }
          : {}),
        ...(a.store !== undefined ? { store: a.store } : {}),
        path: receipt.path,
        version: receipt.version,
        ...(receipt.replaced ? { replaced: true } : {}),
        ...(receipt.valueVersion
          ? { value_version: receipt.valueVersion }
          : {}),
      });
    },
  });

  return {
    tools: [
      listTabs,
      clickAndCapture,
      captureCopy,
      captureDownload,
      releaseTab,
      generateKeypair,
      listHandles,
      discardHandle,
      deposit,
    ],
    status: async () => ({ custody: vault.status() }),
    close: () => {
      for (const s of sessions.values()) s.close();
      sessions.clear();
      vault.clear();
    },
  };
}
