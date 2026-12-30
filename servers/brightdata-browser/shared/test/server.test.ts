import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createMCPServer, hideFieldValues, hideInSnapshot, hideNumbers, TOOLS, TypedNumbers, type CreateMCPServerOptions } from "../build/index.js";
import { API_KEY, fakeApi, fakeBrightData, fakeShop, PASSWORD, USERNAME } from "./fake-brightdata.js";

/** A test number that passes the checksum, and the same as a site would space it. */
const CARD = "4111111111111111";
const SPACED = "4111 1111 1111 1111";
const ZONE_LOGIN = { BRIGHTDATA_BROWSER_USERNAME: USERNAME, BRIGHTDATA_BROWSER_PASSWORD: PASSWORD };

let bright: Awaited<ReturnType<typeof fakeBrightData>>;
let shop: Awaited<ReturnType<typeof fakeShop>>;
const mounts: ReturnType<typeof createMCPServer>[] = [];

beforeAll(async () => {
  bright = await fakeBrightData();
  shop = await fakeShop();
});
afterEach(async () => {
  await Promise.all(mounts.splice(0).map((m) => m.close()));
});
afterAll(async () => {
  shop.close();
  await bright.close();
});

interface Result {
  text: string;
  isError: boolean;
  head: Record<string, unknown>;
  image?: string;
}

/** The mount as strad's host runs it: one server object, a new MCP connection per call. */
function mount(options: Partial<CreateMCPServerOptions> & { env?: () => Record<string, string | undefined> } = {}) {
  const created = createMCPServer({ version: "test", endpoint: bright.endpoint, env: () => ZONE_LOGIN, ...options });
  mounts.push(created);
  const withClient = async <T>(work: (client: Client) => Promise<T>): Promise<T> => {
    const server = new Server({ name: "t", version: "0" }, { capabilities: { tools: {} } });
    await created.registerHandlers(server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      return await work(client);
    } finally {
      await client.close();
    }
  };
  return {
    created,
    list: () => withClient((c) => c.listTools()),
    call: (name: string, args: Record<string, unknown> = {}, timeout = 110_000): Promise<Result> =>
      withClient(async (c) => {
        const result = await c.callTool({ name, arguments: args }, undefined, { timeout });
        const content = result.content as { type: string; text?: string; data?: string }[];
        const text = content.map((block) => block.text ?? "").join("\n");
        let head: Record<string, unknown> = {};
        try {
          head = JSON.parse(text.split("\n\nThe page, from the site.")[0]!) as Record<string, unknown>;
        } catch {
          // An error, in words.
        }
        return { text, isError: result.isError === true, head, image: content.find((block) => block.type === "image")?.data };
      }),
  };
}

const refOf = (text: string, line: RegExp): string => {
  const found = text.split("\n").find((l) => line.test(l));
  const ref = /\[ref=((?:f\d+)?e\d+)\]/.exec(found ?? "")?.[1];
  if (!ref) throw new Error(`no ref on a line matching ${line} in:\n${text}`);
  return ref;
};

describe("a session across calls", () => {
  it("opens, clicks, types, reads and closes, each call on its own MCP connection", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/` });
    expect(opened.isError).toBe(false);
    expect(opened.head).toMatchObject({ http_status: 200, title: "Test shop" });
    const session_id = opened.head.session_id as string;
    expect(session_id).toMatch(/^bs_[\w-]{32}$/);

    const cart = await m.call("click", { session_id, ref: refOf(opened.text, /Go to cart/) });
    expect(cart.head.url).toBe(`${shop.url}/cart`);

    const typed = await m.call("type_text", { session_id, ref: refOf(cart.text, /textbox "Full name"/), text: "Ada Lovelace" });
    expect(typed.head).toMatchObject({ typed_characters: 12, field_holds_text: true });

    const chosen = await m.call("select_option", { session_id, ref: refOf(cart.text, /combobox "Country"/), option: "New Zealand" });
    expect(chosen.text).toMatch(/option "New Zealand" \[selected\]/);

    const paid = await m.call("click", { session_id, ref: refOf(chosen.text, /button "Pay"/) });
    expect(paid.text).toContain("Thank you");
    expect(shop.received.at(-1)).toMatchObject({ name: "Ada Lovelace", country: "New Zealand" });

    expect((await m.call("close_session", { session_id })).head).toEqual({ closed: true });
    expect((await m.call("close_session", { session_id })).head).toEqual({ closed: false });
    expect((await m.call("read_page", { session_id })).text).toMatch(/closed with close_session/);
    await vi.waitFor(() => expect(bright.browsers()).toBe(0), 5_000);
  });

  it("follows a new tab, and comes back when it closes", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/` });
    const session_id = opened.head.session_id as string;
    const help = await m.call("click", { session_id, ref: refOf(opened.text, /link "Help"/) });
    expect(help.text).toContain("Help page");
    expect(help.head.notes).toEqual([expect.stringContaining("new tab")]);
    const back = await m.call("click", { session_id, ref: refOf(help.text, /Close help/) });
    expect(back.head.url).toBe(`${shop.url}/`);
  });

  it("stays with the site when a tab it did not open turns up", async () => {
    // No tab at connect, so strad opens one, and the browser's own comes after it.
    bright.state.startupTab = false;
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/` }).finally(() => (bright.state.startupTab = true));
    const session_id = opened.head.session_id as string;
    await bright.openBlankTab();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const still = await m.call("read_page", { session_id });
    expect(still.head.url).toBe(`${shop.url}/`);
    expect(still.head.notes).toBeUndefined();

    const help = await m.call("click", { session_id, ref: refOf(still.text, /link "Help"/) });
    expect(help.text).toContain("Help page");
    // Newer than the shop's tab and the help tab, and still not the one to go back to.
    await bright.openBlankTab();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const back = await m.call("click", { session_id, ref: refOf(help.text, /Close help/) });
    expect(back.head.url).toBe(`${shop.url}/`);
    expect(back.head.notes).toContainEqual(expect.stringContaining("That tab closed"));
  });

  it("follows a new tab whose opener closes as it opens", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/` });
    const session_id = opened.head.session_id as string;
    const help = await m.call("click", { session_id, ref: refOf(opened.text, /link "Help"/) });
    await m.call("click", { session_id, ref: refOf(help.text, /Move to a new tab/) });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const moved = await m.call("read_page", { session_id });
    expect(moved.head.url).toBe(`${shop.url}/moved`);
  });

  it("does not call an action failed because it closed its own tab", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/` });
    const session_id = opened.head.session_id as string;
    // Playwright rejects some of these and not others, so each is done a few times.
    for (let i = 0; i < 4; i++) {
      const shopPage = await m.call("read_page", { session_id });
      const help = await m.call("click", { session_id, ref: refOf(shopPage.text, /link "Help"/) });
      const back =
        i % 2 === 0
          ? await m.call("click", { session_id, ref: refOf(help.text, /Close help/) })
          : await m.call("type_text", { session_id, ref: refOf(help.text, /Close on Enter/), text: "x", submit: true });
      expect(back.isError).toBe(false);
      expect(back.head.url).toBe(`${shop.url}/`);
      expect(back.head.notes).toContainEqual(expect.stringContaining("That tab closed"));
    }
  });

  it("does not call an action done when its tab closed before it landed", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/` });
    const session_id = opened.head.session_id as string;
    const help = await m.call("click", { session_id, ref: refOf(opened.text, /link "Help"/) });
    // Disabled, so the click waits, and the pop-up expires under it.
    const pay = await m.call("click", { session_id, ref: refOf(help.text, /Pay in a pop-up/) });
    const pending = m.call("click", { session_id, ref: refOf(pay.text, /Pay now/) });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    shop.expire();
    const expired = await pending;
    expect(expired.head.url).toBe(`${shop.url}/help`);
    expect(expired.head.notes).toContainEqual(expect.stringContaining("may or may not have gone through"));
    // Twelve dialogs are more than the notes hold, and none may push this one out.
    const alerts = await m.call("type_text", { session_id, ref: refOf(expired.text, /Alerts, then closes/), text: "4821", one_key_at_a_time: true });
    expect(alerts.head.url).toBe(`${shop.url}/`);
    expect((alerts.head.notes as string[])[0]).toContain("may or may not have gone through");
    // Typing can close the tab partway too.
    const again = await m.call("click", { session_id, ref: refOf(alerts.text, /link "Help"/) });
    const code = await m.call("type_text", {
      session_id,
      ref: refOf(again.text, /One-time code/),
      text: "4821",
      one_key_at_a_time: true,
    });
    expect(code.head.url).toBe(`${shop.url}/`);
    expect(code.head.typed_characters).toBeUndefined();
    expect(code.head.notes).toContainEqual(expect.stringContaining("may or may not have gone through"));
  });

  it("dismisses a dialog and says what it asked", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/` });
    const after = await m.call("click", { session_id: opened.head.session_id, ref: refOf(opened.text, /Order now/) });
    expect(after.head.title).toBe("not ordered");
    expect(after.head.notes).toEqual([expect.stringContaining("Place this order?")]);
  });

  it("returns what a click brought in a moment later", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/` });
    const after = await m.call("click", { session_id: opened.head.session_id, ref: refOf(opened.text, /button "Add"/) });
    expect(after.text).toContain("Added");
  });

  it("pages through a long page", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/long` });
    expect(opened.text).not.toContain("Paragraph number 899");
    let text = opened.text;
    let next = opened.head.next_offset as number | undefined;
    while (next !== undefined) {
      const more = await m.call("read_page", { session_id: opened.head.session_id, offset: next });
      text += more.text;
      next = more.head.next_offset as number | undefined;
    }
    expect(text).toContain("Paragraph number 899");
  });

  it("explains a ref that is not there, and refuses one that is not a ref", async () => {
    const m = mount();
    const { head } = await m.call("open_session", { url: `${shop.url}/` });
    expect((await m.call("click", { session_id: head.session_id, ref: "e9999" })).text).toMatch(/Call read_page/);
    expect((await m.call("click", { session_id: head.session_id, ref: "text=Order" })).text).toMatch(/ref must be/);
  });
});

describe("what was typed stays unsaid", () => {
  it("types a card into a cross-origin frame and never shows it, in text or in a picture", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(process.stdout, "write"), vi.spyOn(process.stderr, "write")];
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/cart` });
    const session_id = opened.head.session_id as string;
    const ref = refOf(opened.text, /textbox "Card number"/);
    expect(ref).toMatch(/^f\d+e/);

    const results = [
      await m.call("type_text", { session_id, ref, text: CARD, one_key_at_a_time: true }),
      await m.call("type_text", { session_id, ref: refOf(opened.text, /textbox "Notes"/), text: SPACED }),
      await m.call("read_page", { session_id }),
    ];
    expect(results[0]!.head).toMatchObject({ field_holds_text: true, typed_characters: 16 });
    const read = results[2]!.text;
    expect(read).toMatch(/textbox "Card number".*\(filled, value hidden\)/);
    expect(read).toMatch(/textbox "Full name".*\(filled, value hidden\)/);
    expect(read).not.toContain("Prefilled Person");

    // The same field with another number in it makes the same picture, frame and all.
    const one = await m.call("take_screenshot", { session_id });
    await m.call("type_text", { session_id, ref: refOf(opened.text, /textbox "Notes"/), text: "5555 5555 5555 4444" });
    const two = await m.call("take_screenshot", { session_id });
    expect(two.image).toBe(one.image);
    await m.call("type_text", { session_id, ref, text: CARD, one_key_at_a_time: true });
    const three = await m.call("take_screenshot", { session_id });
    await m.call("type_text", { session_id, ref, text: "5555555555554444", one_key_at_a_time: true });
    const four = await m.call("take_screenshot", { session_id });
    expect(four.image).toBe(three.image);

    // This field makes the page repeat the number in plain text, and then in the address.
    const mirror = await m.call("type_text", { session_id, ref: refOf(opened.text, /textbox "Card mirror"/), text: CARD });
    const echoed = await m.call("read_page", { session_id });
    expect(echoed.text).toContain("[card number hidden]");
    const paid = await m.call("click", { session_id, ref: refOf(echoed.text, /button "Pay"/) });
    expect(shop.received.at(-1)!.mirror).toBe(CARD);
    expect(paid.head.url).toContain("[card number hidden]");

    const refused = await m.call("type_text", { session_id, ref: "e9999", text: CARD });
    expect(refused.isError).toBe(true);
    const wrongKind = await m.call("type_text", { session_id, ref: refOf(paid.text, /heading "Thank you"/), text: CARD });
    expect(wrongKind.isError).toBe(true);

    for (const { text } of [...results, mirror, echoed, paid, refused, wrongKind]) {
      expect(text.replace(/[\s-]/g, "")).not.toContain(CARD);
    }
    for (const log of logs) {
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/4111/);
      log.mockRestore();
    }
  });

  it("covers a card number the page draws outside a field", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/cart` });
    const session_id = opened.head.session_id as string;
    const ref = refOf(opened.text, /textbox "Card mirror"/);
    const shoot = async (text: string) => {
      await m.call("type_text", { session_id, ref, text });
      return (await m.call("take_screenshot", { session_id })).image;
    };
    // Two numbers of one width, so only their digits could tell the pictures apart.
    expect(await shoot("4111111111111111")).toBe(await shoot("4111111111111112"));
    // The same page does show a word: the cover is not the whole picture.
    expect(await shoot("abcd")).not.toBe(await shoot("wxyz"));
  });

  it("hides field values in every form a snapshot writes them", () => {
    const hidden = hideFieldValues(
      [
        '- textbox "Name" [ref=e1]: secret-a',
        '- textbox "Card" [active] [ref=e2]:',
        "  - /placeholder: 1234 5678",
        "  - text: secret-b",
        "- 'textbox \"Code: three digits\" [ref=e3]': secret-c",
        '- searchbox [ref=e4]: "secret-d: x"',
        '- textbox "Say \\"hi\\"" [ref=e5]: secret-e',
        '- combobox "City" [ref=e6]: secret-f',
        '- combobox "Country" [ref=e7]:',
        '  - option "Peru" [selected]',
        "- textbox ?unexpected? secret-g",
        '- spinbutton "Qty" [ref=e8]: "9"',
        '- textbox "Empty" [ref=e9]',
        '- button "Pay" [ref=e10]',
      ].join("\n"),
    );
    expect(hidden).not.toContain("secret");
    expect(hidden).toContain("/placeholder: 1234 5678");
    expect(hidden).toContain('option "Peru" [selected]');
    expect(hidden).toContain('- textbox "Empty" [ref=e9]\n- button "Pay" [ref=e10]');
    expect(hidden).toContain("Code: three digits");
    expect(hidden).toContain('"Qty" [ref=e8]: (filled, value hidden)');
  });

  it("hides card numbers however they are spaced, and leaves other numbers", () => {
    for (const card of [CARD, SPACED, "4111-1111-1111-1111", "4111+1111+1111+1111", "4111%201111%201111%201111", "378282246310005"]) {
      expect(hideNumbers(`x ${card} y`)).toBe("x [card number hidden] y");
    }
    // The number is found among other digits, which stay.
    expect(hideNumbers(`Visa ${SPACED} 12/28`)).toBe("Visa [card number hidden] 12/28");
    expect(hideNumbers(`${SPACED} 123`)).toBe("[card number hidden] 123");
    expect(hideNumbers(`1 ${SPACED}`)).toBe("1 [card number hidden]");
    expect(hideNumbers("4111.1111.1111.1111, 4111  1111\u20091111 1111")).toBe("[card number hidden], [card number hidden]");
    // A code before it must not throw the reading off, and any mark can separate it.
    for (let code = 0; code < 1000; code++) expect(hideNumbers(`${String(code).padStart(3, "0")} ${SPACED}`)).not.toMatch(/1111/);
    for (const sep of ["/", ":", "·", "•", " • ", "|", "*", "–", "\u2011", "    ", "%2D", "%2B", "%C2%A0", "%2520"]) {
      expect(hideNumbers(["4111", "1111", "1111", "1111"].join(sep)), sep).toBe("[card number hidden]");
    }
    expect(hideNumbers([...CARD].join(" "))).toBe("[card number hidden]");
    expect(hideNumbers("٤١١١ ١١١١ ١١١١ ١١١١, ４１１１１１１１１１１１１１１１")).toBe("[card number hidden], [card number hidden]");
    // Rows of other numbers are not cards, whatever sixteen of their digits add up to.
    for (let n = 400; n < 440; n++) {
      const seats = Array.from({ length: 8 }, (_, i) => n + i).join(" ");
      expect(hideNumbers(seats)).toBe(seats);
      const phones = `4155550${n}, 4155551${n}, 4155552${n}`;
      expect(hideNumbers(phones)).toBe(phones);
    }
    expect(hideNumbers("45.00 52.10 61.00 45.00 52.10 61.05")).toBe("45.00 52.10 61.00 45.00 52.10 61.05");
    for (const other of ["4111111111111112", "+64 7 888 1505", "2026-12-26 12:00:00", "1766712345678"]) {
      expect(hideNumbers(other)).toBe(other);
    }
  });
});

describe("a page that says it somewhere else", () => {
  it("hides a typed number in names, text, title and addresses, and leaves words and refs alone", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/names` });
    const session_id = opened.head.session_id as string;
    expect(opened.text).toContain("In shadow 737");
    await m.call("type_text", { session_id, ref: refOf(opened.text, /- textbox \[ref/), text: "737" });
    const { text, head } = await m.call("read_page", { session_id });
    expect(text).not.toMatch(/(?<!\d)737(?!\d)/);
    expect(text).toMatch(/checkbox "Use code \[hidden\]" \[ref=e\d+\]/);
    expect(text).toContain("CVV[hidden]");
    expect(text).toContain("$73, 7370 and id_[hidden]");
    expect(text).toContain("back=%2Fpay%3Fcvv%3D[hidden]&x=%20[hidden]");
    expect(head.title).toBe("Code [hidden]");
    // A search must not hide its own results.
    expect(text).toContain("9 results for shoes");

    // A field the page does not present as one shows its words and not its numbers.
    await m.call("type_text", { session_id, ref: refOf(text, /"Rich"/), text: "card 4111111111111111 12/28 CVV 995" });
    const rich = await m.call("read_page", { session_id });
    expect(rich.text).not.toMatch(/4111|995/);
  });

  it("hides a code typed a digit at a time", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/boxes` });
    const session_id = opened.head.session_id as string;
    const refs = [...opened.text.matchAll(/textbox \[ref=(e\d+)\]/g)].map((f) => f[1]!);
    for (const [i, text] of ["7", "3", "7"].entries()) await m.call("type_text", { session_id, ref: refs[i]!, text });
    const shown = await m.call("click", { session_id, ref: refOf(opened.text, /button "Show"/) });
    expect(shown.text).toContain("Your code is [hidden]");
  });

  it("remembers the last numbers typed, and the parts of a mixed text", () => {
    const typed = new TypedNumbers();
    typed.add("29/12/2026");
    for (let i = 0; i < 600; i++) typed.add(String(10_000 + i));
    typed.add("4111 1111 1111 1111 12/28 CVV 737");
    expect(hideNumbers("code 737, 12 / 28", typed.known())).toBe("code [hidden], 12 / 28");
    typed.add("12/28");
    expect(hideNumbers("12 / 28 or 1228 or 12/2028", typed.known())).toBe("[hidden] or [hidden] or [hidden]");
    // Prices and times are not the codes whose digits they share.
    typed.add("100");
    const ordinary = "$1.00, 12:28 pm, 1,228 reviews, $737.00 and $1,737";
    expect(hideNumbers(ordinary, typed.known())).toBe(ordinary);
    expect(hideNumbers("$1,737 / month", typed.known())).toBe("$1,737 / month");
    expect(hideNumbers("12 / 28,737", typed.known())).toBe("[hidden],[hidden]");
    expect(hideNumbers("1111 1111,737", typed.known())).toContain(",[hidden]");
    typed.add("9".repeat(5_000));
    expect(hideNumbers("In 2026", typed.known())).toBe("In 2026");
  });

  it("passes no page text off as a ref", () => {
    const typed = new TypedNumbers();
    typed.add("737");
    const out = hideInSnapshot('- button "Pay [ref=e737]" [ref=e737] [cursor=pointer]: "[ref=e737]"\n- text: "[ref=e737]"', typed.known());
    expect(out).toBe('- button "Pay [ref=e[hidden]]" [ref=e737] [cursor=pointer]: "[ref=e[hidden]]"\n- text: "[ref=e[hidden]]"');
  });

  it("stays quick on a page made to be slow", () => {
    const typed = new TypedNumbers();
    for (let i = 0; i < 500; i++) typed.add("1".repeat(3 + (i % 38)) + i);
    for (const unit of ["4", "4 ", "1 ", "111 ", "%25", "%20", "4111-", '"\\', "[ref=", "- textbox "]) {
      const started = performance.now();
      hideInSnapshot(`- text: ${unit.repeat(300_000 / unit.length)}`, typed.known());
      expect(performance.now() - started, unit).toBeLessThan(4_000);
    }
    // The worst case: long numbers of one pattern, on a page that repeats it.
    const same = new TypedNumbers();
    for (let i = 3; i <= 40; i++) for (const n of ["1", "123", "12", "4111"]) same.add(n.repeat(40).slice(0, i));
    for (const unit of ["1", "111,", "123", "1 2 3 ", "4111 ", "12"]) {
      const started = performance.now();
      const out = hideInSnapshot(`- text: ${unit.repeat(300_000 / unit.length)}`, same.known());
      expect(performance.now() - started, unit).toBeLessThan(6_000);
      expect(out, unit).not.toMatch(/\d{3}/);
    }
  });

  it("covers numbers in a picture where they are drawn, whatever draws them", async () => {
    const m = mount();
    const shoot = async (path: string) => {
      const { head } = await m.call("open_session", { url: `${shop.url}${path}` });
      const { image } = await m.call("take_screenshot", { session_id: head.session_id });
      await m.call("close_session", { session_id: head.session_id });
      expect(image, path).toBeTruthy();
      return image;
    };
    expect(await shoot("/drawn")).toBe(await shoot("/drawn-other"));
    // Playwright's own mask is misplaced on a page that zooms itself.
    expect(await shoot("/zoomed")).toBe(await shoot("/zoomed-other"));
    // Nor can the page's own styles take a cover away.
    expect(await shoot("/styled")).toBe(await shoot("/styled-other"));
  });

  it("gives no picture of a page that moves under its covers", async () => {
    const m = mount();
    const { head } = await m.call("open_session", { url: `${shop.url}/moving` });
    const shot = await m.call("take_screenshot", { session_id: head.session_id });
    expect(shot.image).toBeUndefined();
    expect(shot.text).toMatch(/keeps moving/);
  });

  it("covers a typed code on every line that repeats it, and takes the cover off again", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/names` });
    const session_id = opened.head.session_id as string;
    const ref = refOf(opened.text, /- textbox \[ref/);
    const shoot = async (text: string) => {
      await m.call("type_text", { session_id, ref, text });
      return (await m.call("take_screenshot", { session_id })).image;
    };
    // The shadow root says 737 whichever is typed, so type it once first.
    await shoot("737");
    expect(await shoot("377")).toBe(await shoot("773"));
    expect(await shoot("abc")).not.toBe(await shoot("xyz"));
  });

  it("reads and pictures a page with a frame that has not loaded", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/lazy` });
    expect(opened.text).toContain("Above");
    expect((await m.call("take_screenshot", { session_id: opened.head.session_id })).image).toBeTruthy();
  }, 60_000);

  it("hides a card next to its expiry and code, and covers it in the picture", async () => {
    const m = mount();
    const { text } = await m.call("open_session", { url: `${shop.url}/review` });
    expect(text.match(/\[card number hidden\]/g)).toHaveLength(3);
    expect(text).not.toContain("1111");
  });

  it("hides a card, a date and a code that the page sets side by side", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/joined` });
    expect(opened.text).toContain("[card number hidden]12/28737");
    expect(opened.text).not.toMatch(/1111|10005/);
    const typed = new TypedNumbers();
    for (const text of ["4111111111111111", "12/28", "737"]) typed.add(text);
    const said = [
      `${SPACED}12/28737`, "4111111111111111737", "4111-1111-1111-1111737", "4111111111111111,12/28,737", `${SPACED}:12:28:737`,
      "12/28,737", "12/28.737", "CVV 737,12/28", "CVV:737,Exp:12/28", "12/28 | 737", "12/2028737", "Visa 4111111111111111.737",
    ];
    for (const text of said) expect(hideNumbers(text, typed.known()), text).not.toMatch(/1111|737|28/);
  });

  it("hides them in every order, with every mark between them, and with none", () => {
    const joins = ["", " ", "  ", ",", ", ", ".", ":", ": ", "/", " / ", "|", " · ", "-", "\u00a0", " Exp ", "CVV", "%20", "%2C"];
    const shown: string[] = [];
    const cards = [CARD, SPACED, "4111-1111-1111-1111", "378282246310005", "3782 822463 10005", "5555 5555 5555 4444"];
    for (const typedAs of [(c: string) => c, (c: string) => c.replace(/\D/g, "")]) {
      for (const card of cards) {
        for (const expiry of ["12/28", "12 / 28", "12/2028", "1228"]) {
          const typed = new TypedNumbers();
          for (const text of [typedAs(card), "12/28", "737"]) typed.add(text);
          const wanted = typed.known();
          const orders = [[card, expiry, "737"], [card, "737", expiry], [expiry, card, "737"], [expiry, "737", card], ["737", card, expiry], ["737", expiry, card], ["1", card, "737"], [card, card, "737"]];
          for (const parts of orders) {
            for (const a of joins) {
              for (const b of joins) {
                const text = parts[0]! + a + parts[1]! + b + parts[2]!;
                const left = hideNumbers(text, wanted);
                if (/737|4111|1111|5555|4444|3782|82246|0005/.test(left.replace(/%2[0C]/g, " "))) shown.push(`${text} => ${left}`);
              }
            }
          }
        }
      }
    }
    expect(shown.slice(0, 25)).toEqual([]);
  });

  it("hides a typed code in the address it is sent in, and on the page after", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/names` });
    const session_id = opened.head.session_id as string;
    await m.call("type_text", { session_id, ref: refOf(opened.text, /- textbox \[ref/), text: "1200" });
    const sent = await m.call("click", { session_id, ref: refOf(opened.text, /button "Send"/) });
    expect(sent.head.url).toBe(`${shop.url}/names?cvv=[hidden]`);
  });

  it("covers a typed code the page draws outside a field", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/cart` });
    const session_id = opened.head.session_id as string;
    const ref = refOf(opened.text, /textbox "Card mirror"/);
    const shoot = async (text: string) => {
      await m.call("type_text", { session_id, ref, text });
      return (await m.call("take_screenshot", { session_id })).image;
    };
    expect(await shoot("737")).toBe(await shoot("373"));
  });
});

describe("a page that misbehaves", () => {
  it("leaves a page that asks to stay", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/stay` });
    const session_id = opened.head.session_id as string;
    // Chromium asks only once a person has touched the page.
    await m.call("type_text", { session_id, ref: refOf(opened.text, /textbox/), text: "typed", one_key_at_a_time: true });
    expect((await m.call("click", { session_id, ref: refOf(opened.text, /Leave/) })).text).toContain("Help page");
  });

  it("keeps a few of many dialogs, with a card cut short still hidden", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/alerts` });
    const after = await m.call("click", { session_id: opened.head.session_id, ref: refOf(opened.text, /button "Alerts"/) });
    const notes = after.head.notes as string[];
    expect(notes).toHaveLength(11);
    expect(notes[10]).toBe("And 30 more like these.");
    expect(after.text).not.toContain("4111");
  });

  it("ends a session whose page hangs, and says so", async () => {
    const m = mount({ callMs: 8_000 });
    const opened = await m.call("open_session", { url: `${shop.url}/hang` });
    const session_id = opened.head.session_id as string;
    const ref = refOf(opened.text, /button "Next"/);
    await m.call("click", { session_id, ref: refOf(opened.text, /button "Hang"/) });
    const next = await m.call("click", { session_id, ref });
    expect(next.isError).toBe(true);
    expect((await m.call("press_key", { session_id, key: "Tab" })).text).toMatch(/stopped answering/);
    expect(m.created.sessionCount()).toBe(0);
  }, 40_000);

  it("answers still_loading for a page that never comes", async () => {
    const m = mount();
    const opened = await m.call("open_session", { url: `${shop.url}/slow` });
    expect(opened.isError).toBe(false);
    expect(opened.head).toMatchObject({ still_loading: true });
  }, 90_000);

  it("blames the login for a refused login only", async () => {
    const m = mount();
    const r = await m.call("open_session", { url: "http://127.0.0.1:1/401" });
    expect(r.text).not.toMatch(/login/);
    expect(r.text).toMatch(/ERR_/);
  });

  it("goes on after a load that failed", async () => {
    const m = mount();
    const { head } = await m.call("open_session", { url: `${shop.url}/` });
    await m.call("navigate", { session_id: head.session_id, url: "http://127.0.0.1:1/" });
    expect((await m.call("navigate", { session_id: head.session_id, url: `${shop.url}/help` })).text).toContain("Help page");
  });
});

describe("whose session, and for how long", () => {
  it("opens nothing to a caller without the id, and says nothing about the others", async () => {
    const m = mount();
    const a = await m.call("open_session", { url: `${shop.url}/cart` });
    const b = await m.call("open_session", { url: `${shop.url}/long` });
    expect(a.head.session_id).not.toBe(b.head.session_id);
    const guess = `${(a.head.session_id as string).slice(0, -1)}_`;
    for (const name of TOOLS.map((t) => t.name).filter((n) => n !== "open_session" && n !== "close_session")) {
      const r = await m.call(name, { session_id: guess, url: shop.url, ref: "e1", text: "x", option: "x", key: "Tab" });
      expect(r.text, name).toMatch(/^No such browser session/);
      expect(r.text).not.toContain((a.head.session_id as string).slice(0, 12));
    }
    expect((await m.call("close_session", { session_id: guess })).head).toEqual({ closed: false });
    expect((await m.call("read_page", { session_id: a.head.session_id })).text).toContain("Checkout");
    expect((await m.call("read_page", { session_id: b.head.session_id })).text).toContain("Paragraph number 1");
  });

  it("closes a session nobody uses, but not one in use, and says why", async () => {
    const m = mount({ idleMs: 1_500 });
    const { head } = await m.call("open_session", { url: `${shop.url}/` });
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 700));
      expect((await m.call("read_page", { session_id: head.session_id })).isError).toBe(false);
    }
    await vi.waitFor(() => expect(m.created.sessionCount()).toBe(0), 6_000);
    await vi.waitFor(() => expect(bright.browsers()).toBe(0), 5_000);
    expect((await m.call("read_page", { session_id: head.session_id })).text).toMatch(/nobody used it/);
  });

  it("closes a session at its age limit, however busy", async () => {
    const m = mount({ maxAgeMs: 1_500 });
    const { head } = await m.call("open_session", { url: `${shop.url}/` });
    await vi.waitFor(async () => expect((await m.call("read_page", { session_id: head.session_id })).text).toMatch(/reached the/), {
      timeout: 6_000,
      interval: 200,
    });
  });

  it("refuses one session too many without asking BrightData, and counts one still opening", async () => {
    const m = mount({ maxSessions: 1 });
    const connections = bright.usernames.length;
    const both = await Promise.all([m.call("open_session", { url: `${shop.url}/` }), m.call("open_session", { url: `${shop.url}/` })]);
    expect(both.map((r) => r.isError).sort()).toEqual([false, true]);
    expect(both.find((r) => r.isError)!.text).toMatch(/All 1 browser sessions are in use/);
    expect(bright.usernames.length).toBe(connections + 1);
  });

  it("says so when BrightData ends the browser", async () => {
    const m = mount();
    const { head } = await m.call("open_session", { url: `${shop.url}/` });
    bright.kill();
    await vi.waitFor(() => expect(m.created.sessionCount()).toBe(0), 5_000);
    expect((await m.call("read_page", { session_id: head.session_id })).text).toMatch(/BrightData ended it/);
  });

  it("closes every browser when strad shuts down", async () => {
    const m = mount();
    await m.call("open_session", { url: `${shop.url}/` });
    await m.call("open_session", { url: `${shop.url}/` });
    expect(bright.browsers()).toBe(2);
    await m.created.close();
    await vi.waitFor(() => expect(bright.browsers()).toBe(0), 5_000);
    expect((await m.call("open_session", { url: `${shop.url}/` })).text).toMatch(/restarting/);
  });

  it("closes a session whose caller left before it had the id", async () => {
    const m = mount();
    await expect(m.call("open_session", { url: `${shop.url}/slow` }, 2_500)).rejects.toThrow(/timed out/);
    await vi.waitFor(() => expect(m.created.sessionCount()).toBe(0), 5_000);
    await vi.waitFor(() => expect(bright.browsers()).toBe(0), 5_000);
  });

  it("opens when BrightData never answers the CAPTCHA setting", async () => {
    bright.state.ignoreCaptcha = true;
    try {
      expect((await mount().call("open_session", { url: `${shop.url}/` })).isError).toBe(false);
    } finally {
      bright.state.ignoreCaptcha = false;
    }
  });

  it("leaves no session behind when the first page does not load", async () => {
    const m = mount();
    const r = await m.call("open_session", { url: "http://127.0.0.1:1/" });
    expect(r.isError).toBe(true);
    expect(m.created.sessionCount()).toBe(0);
  });
});

describe("the login", () => {
  it("lists its tools with nothing configured, and names what is missing on a call", async () => {
    const m = mount({ env: () => ({}) });
    expect((await m.list()).tools.map((t) => t.name)).toEqual([
      "open_session", "navigate", "read_page", "click", "type_text", "select_option", "press_key", "take_screenshot", "close_session",
    ]);
    expect((await m.call("open_session", { url: shop.url })).text).toMatch(/BRIGHTDATA_API_KEY is not set/);
    const half = mount({ env: () => ({ BRIGHTDATA_BROWSER_USERNAME: USERNAME, BRIGHTDATA_API_KEY: API_KEY }) });
    expect((await half.call("open_session", { url: shop.url })).text).toMatch(/BRIGHTDATA_BROWSER_PASSWORD is not set/);
  });

  it("gets the zone's login with the account key, and passes the country on", async () => {
    const api = fakeApi();
    const m = mount({ env: () => ({ BRIGHTDATA_API_KEY: API_KEY }), fetch: api.fetch });
    expect((await m.call("open_session", { url: `${shop.url}/`, country: "NZ" })).isError).toBe(false);
    expect(api.calls.sort()).toEqual(["/status", "/zone/passwords?zone=mcp_browser"]);
    expect(bright.usernames.at(-1)).toBe(`${USERNAME}-country-nz`);
  });

  it("tells a refused key from a missing zone, and quotes no credential", async () => {
    const env = () => ({ BRIGHTDATA_API_KEY: API_KEY });
    const refused = await mount({ env, fetch: fakeApi({ status: 403 }).fetch }).call("open_session", { url: shop.url });
    expect(refused.text).toMatch(/refused BRIGHTDATA_API_KEY \(HTTP 403\)/);
    const noZone = await mount({ env, fetch: fakeApi({ zone: "other" }).fetch }).call("open_session", { url: shop.url });
    expect(noZone.text).toMatch(/no zone named "mcp_browser"/);
    const wrong = await mount({ env: () => ({ ...ZONE_LOGIN, BRIGHTDATA_BROWSER_PASSWORD: "stale-password-1" }) }).call("open_session", { url: shop.url });
    expect(wrong.text).toMatch(/refused the browser zone's login/);
    for (const r of [refused, noZone, wrong]) expect(r.text).not.toMatch(new RegExp(`${API_KEY}|${PASSWORD}|stale-password-1`));
  });

  it("opens web pages only", async () => {
    const m = mount();
    for (const url of ["file:///etc/passwd", "chrome://version", "javascript:alert(1)", "example.com"]) {
      expect((await m.call("open_session", { url })).text).toMatch(/^url must/);
    }
  });
});
