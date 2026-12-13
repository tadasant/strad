import { describe, expect, it, vi } from "vitest";
import type {
  ParameterResolver,
  StoreWrite,
} from "../src/secrets/parameters/types.ts";
import {
  ChainSecretProvider,
  StoreSecretProvider,
} from "../src/secrets/provider/index.ts";
import { resolveRefsAsync } from "../src/secrets/provider/resolve.ts";
import { SecretNotFoundError } from "../src/secrets/provider/types.ts";

/**
 * tadasant/strad#654: a console token mint dropped the process's reading of the
 * store, and the next `tools/list` on an unrelated slug read cold, came back
 * without one of that slug's three names, and threw `SecretNotFoundError` —
 * `not_transient`, ERROR, a page — for a credential nobody had touched.
 *
 * `StoreSecretProvider.get` used to take that one cold reading as the store's
 * answer: the snapshot was seconds old, younger than `negativeTtlMs`, so a miss
 * was not re-read. These pin the rule that replaced it. A miss is SUSPECT, and
 * gets one more read, when the name was served before or when the read was
 * superseded before it could answer. A name never served still misses at
 * once, so an unseeded `${REF}` stays loud.
 */

const NS = "/strad/test/gateway/static/";
/** An hour, as deployed. Every test here runs well inside it. */
const NEGATIVE_TTL = 3_600_000;

/**
 * A resolver modelling the GCP client's snapshot: `resolve()` answers from what
 * it holds until `forget()` drops it. `gaps` is how many of the next store
 * reads come back WITHOUT the named variables — the cold re-enumeration that
 * returned short in #654.
 */
function store(values: Record<string, string>) {
  let held: Record<string, string> | undefined;
  let heldAt = 0;
  let t = 1_000_000;
  let reads = 0;
  let gaps: { left: number; names: string[] } = { left: 0, names: [] };
  const forgets: Array<StoreWrite | undefined> = [];
  const resolver: ParameterResolver = {
    async resolve() {
      if (!held) {
        reads += 1;
        const snap = { ...values };
        if (gaps.left > 0) {
          gaps.left -= 1;
          for (const n of gaps.names) delete snap[n];
        }
        held = snap;
        heldAt = t;
      }
      return { ...held };
    },
    forget(write?: StoreWrite) {
      forgets.push(write);
      held = undefined;
    },
    snapshotAgeMs() {
      return held ? t - heldAt : Infinity;
    },
  };
  return {
    resolver,
    reads: () => reads,
    forgets,
    now: () => t,
    advance: (ms: number) => (t += ms),
    /** The next `n` store reads come back without `names`. */
    shortBy: (n: number, ...names: string[]) => (gaps = { left: n, names }),
    remove: (name: string) => delete values[name],
  };
}

function provider(s: ReturnType<typeof store>, negativeTtlMs = NEGATIVE_TTL) {
  return new StoreSecretProvider(s.resolver, NS, {
    negativeTtlMs,
    now: s.now,
    onWarn: () => {},
  });
}

const SLUG_HEADERS =
  "${IMESSAGE_CF_ACCESS_CLIENT_ID}:${IMESSAGE_CF_ACCESS_CLIENT_SECRET}:${IMESSAGE_MCP_API_KEY}";
const SLUG_VALUES = {
  IMESSAGE_CF_ACCESS_CLIENT_ID: "id.access",
  IMESSAGE_CF_ACCESS_CLIENT_SECRET: "cf-secret",
  IMESSAGE_MCP_API_KEY: "mcp-key",
  STRAD_TOKENS: "[]",
};

describe("a write's invalidate, then a cold read that comes back short (#654)", () => {
  it("re-reads once and resolves the slug's refs, instead of throwing SecretNotFoundError", async () => {
    const s = store({ ...SLUG_VALUES });
    const p = provider(s);
    // The slug has been working: every name was served from the store.
    expect(await resolveRefsAsync(SLUG_HEADERS, p)).toBe(
      "id.access:cf-secret:mcp-key",
    );
    expect(s.reads()).toBe(1);

    // A token mint: the write invalidates, naming only the roster it wrote.
    s.advance(1_000);
    p.invalidate({ written: [`${NS}STRAD_TOKENS`] });
    // The cold re-read that follows comes back without one of the slug's names.
    s.shortBy(1, "IMESSAGE_MCP_API_KEY");

    // Seconds later — far inside negativeTtlMs, which used to forbid a re-read.
    s.advance(4_000);
    expect(await resolveRefsAsync(SLUG_HEADERS, p)).toBe(
      "id.access:cf-secret:mcp-key",
    );
    // One read for the short answer, one for the retry. No more.
    expect(s.reads()).toBe(3);
    // The retry is a RE-READ, not a write: it costs nobody a last good value.
    expect(s.forgets.at(-1)).toEqual({ written: [] });
  });

  it("the same race, without the retry's second read, is what paged", async () => {
    // The same short read with nothing served before it: there is no evidence
    // the name exists, so it is the store's answer. This is the shape an
    // unseeded name has, and the reason the rule keys on `served`.
    const s = store({ ...SLUG_VALUES });
    const p = provider(s);
    s.shortBy(1, "IMESSAGE_MCP_API_KEY");
    await expect(resolveRefsAsync(SLUG_HEADERS, p)).rejects.toBeInstanceOf(
      SecretNotFoundError,
    );
    expect(s.reads()).toBe(1);
  });

  it("a read superseded by a write landing mid-flight is re-read, not reported absent", async () => {
    // Every read waits until the test lets it answer, so a write can be landed
    // on exactly the read in flight.
    const waiting: Array<() => void> = [];
    let reads = 0;
    const resolver: ParameterResolver = {
      async resolve() {
        reads += 1;
        await new Promise<void>((r) => waiting.push(r));
        return { ...SLUG_VALUES };
      },
      forget() {},
      snapshotAgeMs: () => 0,
    };
    const p = new StoreSecretProvider(resolver, NS, {
      negativeTtlMs: NEGATIVE_TTL,
      onWarn: () => {},
    });
    const next = async (n: number) => {
      await vi.waitFor(() => expect(waiting.length).toBe(n));
    };

    const pending = p.get("IMESSAGE_MCP_API_KEY");
    // The first read is in flight when a write lands: it is discarded, and
    // `NamespaceView.get` reads once more.
    await next(1);
    p.invalidate({ written: [`${NS}STRAD_TOKENS`] });
    waiting[0]!();
    // A second write lands on THAT read too, so the view commits nothing and
    // answers `{}` — which is not the store saying the name is absent.
    await next(2);
    p.invalidate({ written: [`${NS}STRAD_TOKENS`] });
    waiting[1]!();
    // The suspect-miss re-read.
    await next(3);
    waiting[2]!();
    expect(await pending).toBe("mcp-key");
    expect(reads).toBe(3);
  });
});

describe("the suspect re-read is shared", () => {
  it("concurrent requests racing one short read ALL get the second look", async () => {
    const s = store({ ...SLUG_VALUES });
    const p = provider(s);
    await resolveRefsAsync(SLUG_HEADERS, p);
    p.invalidate({ written: [`${NS}STRAD_TOKENS`] });
    s.shortBy(1, "IMESSAGE_MCP_API_KEY");
    // A `tools/list`, a reachability probe and another request, all at once.
    const results = await Promise.all([
      resolveRefsAsync(SLUG_HEADERS, p),
      resolveRefsAsync(SLUG_HEADERS, p),
      p.get("IMESSAGE_MCP_API_KEY"),
    ]);
    expect(results).toEqual([
      "id.access:cf-secret:mcp-key",
      "id.access:cf-secret:mcp-key",
      "mcp-key",
    ]);
    // The first read, the short one, and ONE shared re-read.
    expect(s.reads()).toBe(3);
  });

  it("a reading short by several names costs one re-read and one forget, not one each", async () => {
    const s = store({ ...SLUG_VALUES });
    const p = provider(s);
    await resolveRefsAsync(SLUG_HEADERS, p);
    p.invalidate({ written: [`${NS}STRAD_TOKENS`] });
    const forgetsBefore = s.forgets.length;
    s.shortBy(
      1,
      "IMESSAGE_CF_ACCESS_CLIENT_ID",
      "IMESSAGE_CF_ACCESS_CLIENT_SECRET",
      "IMESSAGE_MCP_API_KEY",
    );
    expect(await resolveRefsAsync(SLUG_HEADERS, p)).toBe(
      "id.access:cf-secret:mcp-key",
    );
    expect(s.reads()).toBe(3);
    expect(s.forgets.slice(forgetsBefore)).toEqual([{ written: [] }]);
  });
});

describe("a genuinely missing name still fails loudly", () => {
  it("an unseeded ref throws SecretNotFoundError and costs no extra read", async () => {
    const s = store({ ...SLUG_VALUES });
    const p = provider(s);
    await resolveRefsAsync(SLUG_HEADERS, p);
    p.invalidate({ written: [`${NS}STRAD_TOKENS`] });
    const before = s.reads();
    await expect(resolveRefsAsync("Bearer ${NEVER_SEEDED}", p)).rejects.toThrow(
      new SecretNotFoundError("NEVER_SEEDED").message,
    );
    // The invalidate's cold read, and nothing else: never served, never chased.
    expect(s.reads()).toBe(before + 1);
  });

  it("a name that was really deleted throws after ONE re-read, and costs nothing after that", async () => {
    const s = store({ ...SLUG_VALUES });
    const p = provider(s);
    await resolveRefsAsync(SLUG_HEADERS, p);
    s.remove("IMESSAGE_MCP_API_KEY");
    p.invalidate({ written: [`${NS}IMESSAGE_MCP_API_KEY`] });

    await expect(resolveRefsAsync(SLUG_HEADERS, p)).rejects.toBeInstanceOf(
      SecretNotFoundError,
    );
    const afterFirst = s.reads();
    // The cold read plus the one suspect re-read.
    expect(afterFirst).toBe(3);

    // Every later miss is the store's answer: no re-read per request.
    for (let i = 0; i < 5; i++) {
      s.advance(1_000);
      await expect(resolveRefsAsync(SLUG_HEADERS, p)).rejects.toBeInstanceOf(
        SecretNotFoundError,
      );
    }
    expect(s.reads()).toBe(afterFirst);
  });

  it("a name that comes back after its disappearance is suspect again", async () => {
    const s = store({ ...SLUG_VALUES });
    const p = provider(s);
    expect(await p.get("IMESSAGE_MCP_API_KEY")).toBe("mcp-key");
    s.shortBy(2, "IMESSAGE_MCP_API_KEY");
    p.invalidate({ written: [] });
    // Short twice in a row: the retry is spent, and the miss is reported.
    expect(await p.get("IMESSAGE_MCP_API_KEY")).toBeNull();
    // Healed. A hit puts it back in `served`, so the next short read retries.
    p.invalidate({ written: [] });
    expect(await p.get("IMESSAGE_MCP_API_KEY")).toBe("mcp-key");
    s.shortBy(1, "IMESSAGE_MCP_API_KEY");
    p.invalidate({ written: [] });
    expect(await p.get("IMESSAGE_MCP_API_KEY")).toBe("mcp-key");
  });
});

describe("the per-server layer", () => {
  it("still does not chase a name it never served, so a gateway-resolved name costs it nothing", async () => {
    const s = store({ ...SLUG_VALUES });
    const shared = provider(s);
    // The shared layer answers; the slug's own namespace is the normal miss.
    const ownOnly = store({});
    const ownLayer = new StoreSecretProvider(
      ownOnly.resolver,
      "/strad/test/mcp/imessage/static/",
      { negativeTtlMs: Infinity, now: ownOnly.now, onWarn: () => {} },
    );
    const chain = new ChainSecretProvider([ownLayer, shared]);
    for (let i = 0; i < 3; i++) {
      expect(await chain.get("IMESSAGE_MCP_API_KEY")).toBe("mcp-key");
      chain.invalidate({ written: [`${NS}STRAD_TOKENS`] });
    }
    // One cold read per invalidate, and never a second one for the miss.
    expect(ownOnly.reads()).toBe(3);
  });
});
