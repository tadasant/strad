/**
 * What a page may say back.
 *
 * An agent types into this browser, and what it types can be a card number. A
 * page shows it back as text and in a screenshot, and both leave here as a tool
 * result, which is kept in the caller's transcript. So:
 *
 *  - the value on a text field's own line is left out of the snapshot, whoever
 *    put it there ({@link hideFieldValues});
 *  - a NUMBER typed in this session is hidden wherever the page repeats it: a
 *    label's name, the next page, the address ({@link TypedNumbers}). Words are
 *    not, or a search would hide its own results;
 *  - a payment card number is hidden too, typed here or not;
 *  - a screenshot has the same numbers, and every text field, painted over.
 *
 * ONE SCAN DOES ALL OF IT ({@link hiddenRanges}), in this process for text and in
 * the page for a picture. It is linear in the text, because a page chooses the
 * text and this process serves every other mount too.
 *
 * What this does not cover is a number the page splits between elements or lines,
 * or draws some other way than as text: an image, CSS content, a closed shadow root.
 */

const HIDDEN = "(filled, value hidden)";

/** Roles whose snapshot line carries what was typed into them. */
const FIELD = /^(\s*)- '?(textbox|searchbox|spinbutton|combobox)\b/;

/** `role "name" [attr] [ref=e1]`, then an optional `: value`. */
const FIELD_LINE =
  /^(\s*- )((?:textbox|searchbox|spinbutton|combobox)(?: "(?:[^"\\]|\\.)*")?(?: \[[^\]]*\])*)(?::(?: (.*))?)?$/;
/** The same with the key single-quoted, as YAML does when a name holds `: `. */
const QUOTED_FIELD_LINE = /^(\s*- )('(?:textbox|searchbox|spinbutton|combobox)(?:[^']|'')*')(?::(?: (.*))?)?$/;

const indentOf = (line: string): number => line.length - line.trimStart().length;

/**
 * A snapshot with every text field's value replaced by the fact that it has one.
 *
 * A `<select>` is a combobox too. Its options are page content, not something
 * typed, so they stay: the agent needs them to choose. A line that starts as a
 * field and does not parse is cut to its role, never passed through.
 */
export function hideFieldValues(snapshot: string): string {
  const out: string[] = [];
  const lines = snapshot.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const start = FIELD.exec(line);
    if (!start) {
      out.push(line);
      continue;
    }
    const indent = start[1]!.length;
    const role = start[2]!;
    const parsed = FIELD_LINE.exec(line) ?? QUOTED_FIELD_LINE.exec(line);

    // The lines nested under the field: its placeholder, its options, its value.
    const kept: string[] = [];
    let filled = false;
    while (i + 1 < lines.length && indentOf(lines[i + 1]!) > indent && lines[i + 1]!.trim() !== "") {
      const child = lines[++i]!;
      const body = child.trimStart();
      if (body.startsWith("- /placeholder:") || (role === "combobox" && /^- '?option\b/.test(body))) kept.push(child);
      else filled = true;
    }

    if (!parsed) {
      out.push(`${start[1]}- ${role} (details hidden)`, ...kept);
      continue;
    }
    if (parsed[3]) filled = true;
    out.push(`${parsed[1]}${parsed[2]}${filled ? `: ${HIDDEN}` : kept.length > 0 ? ":" : ""}`, ...kept);
  }
  return out.join("\n");
}

/** The numbers to look for, arranged so that most positions are dismissed at a glance. */
export interface Known {
  numbers: Set<string>;
  /** Shortest first. */
  lengths: number[];
  /** The first three digits of each. */
  heads: Set<string>;
}

export function known(numbers: Iterable<string>): Known {
  const all = new Set(numbers);
  return { numbers: all, lengths: [...new Set([...all].map((n) => n.length))].sort((a, b) => a - b), heads: new Set([...all].map((n) => n.slice(0, 3))) };
}

/** Where a number starts and ends in the text, and whether it is a card's. */
export type Range = [start: number, end: number, card: boolean];

/**
 * Every place in `text` that says a known number or a card number, however it is
 * spaced and punctuated, in ASCII, full-width, Arabic or Devanagari digits, plain
 * or percent-encoded.
 *
 * SELF-CONTAINED, because its source is also run inside the page: it may use
 * nothing from this module.
 *
 * A card is digits with a network's prefix, length and checksum. Every position is
 * tried and every hit is kept, because a site prints an expiry date or a security
 * code on either side of the number.
 */
export function hiddenRanges(text: string, wanted: Known): Range[] {
  const ranges: Range[] = [];
  const zeros = [0x30, 0x660, 0x6f0, 0x966, 0xff10];
  const lengthsOf = (d: string, i: number): number[] => {
    const two = Number(d.slice(i, i + 2));
    const three = Number(d.slice(i, i + 3));
    const four = Number(d.slice(i, i + 4));
    if (d[i] === "4") return [13, 16, 19];
    if ((two >= 51 && two <= 55) || (four >= 2221 && four <= 2720)) return [16];
    if (two === 34 || two === 37) return [15];
    if ((three >= 300 && three <= 305) || two === 36 || two === 38 || two === 39) return [14, 16];
    if (two === 35) return [16];
    if (four === 6011 || (three >= 644 && three <= 649) || two === 65) return [16, 19];
    if (two === 62) return [16, 17, 18, 19];
    return [];
  };
  const checks = (d: string, from: number, length: number): boolean => {
    let sum = 0;
    for (let k = 0; k < length; k++) {
      let v = d.charCodeAt(from + length - 1 - k) - 48;
      if (k % 2 === 1 && (v *= 2) > 9) v -= 9;
      sum += v;
    }
    return sum % 10 === 0;
  };

  const scan = (decode: boolean): void => {
    let digits = "";
    let chunk = "";
    const starts: number[] = [];
    const ends: number[] = [];
    // How much stands between a digit and the one before it. 9 is "not one number".
    const gaps: number[] = [];
    let gap = 9;
    for (let i = 0; i < text.length; ) {
      let size = 1;
      let code = text.charCodeAt(i);
      if (decode && code === 37) {
        // `%20`, and `%2520` when an address is carried inside another.
        let at = i + 1;
        while (text.startsWith("25", at) && /^[0-9a-f]{2}$/i.test(text.slice(at + 2, at + 4))) at += 2;
        const hex = text.slice(at, at + 2);
        if (/^[0-9a-f]{2}$/i.test(hex)) {
          code = parseInt(hex, 16);
          size = at + 2 - i;
          // Part of a longer character, a no-break space say.
          if (code > 127) code = 32;
        }
      }
      let digit = -1;
      for (const zero of zeros) if (code >= zero && code <= zero + 9) digit = code - zero;
      if (digit >= 0) {
        chunk += digit;
        if (chunk.length > 4096) {
          digits += chunk;
          chunk = "";
        }
        starts.push(i);
        ends.push(i + size);
        gaps.push(gap);
        gap = 0;
      } else if (code === 10 || code === 13 || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
        gap = 9;
      } else if (gap < 9) {
        gap++;
      }
      i += size;
    }
    digits += chunk;

    // How far one number can run from each digit: up to where the gap is too wide.
    const reach = new Array<number>(digits.length);
    for (let i = digits.length - 1; i >= 0; i--) reach[i] = i + 1 < digits.length && gaps[i + 1]! <= 4 ? reach[i + 1]! : i + 1;

    // Cards are printed solid, in groups of three or more, or a digit at a time. A
    // row of prices is none of those. The last group can be short.
    const grouped = (from: number, end: number): boolean => {
      let size = 1;
      let least = Infinity;
      let most = 0;
      for (let i = from + 1; i < end; i++) {
        if (gaps[i] === 0) {
          size++;
          continue;
        }
        least = Math.min(least, size);
        most = Math.max(most, size);
        size = 1;
      }
      return least >= 3 || Math.max(most, size) === 1;
    };

    // The end of the solid run each digit is in.
    const runEnd = new Array<number>(digits.length);
    for (let i = digits.length - 1; i >= 0; i--) runEnd[i] = i + 1 < digits.length && gaps[i + 1] === 0 ? runEnd[i + 1]! : i + 1;

    // Spaced as cards are printed: 4-4-4-4, or 4-6-5. What stands on either side is not
    // part of it, even with nothing between: elements side by side are read as one text.
    const printed = (from: number, length: number): boolean => {
      for (let k = 1; k < length; k++) {
        const space = length === 15 ? k === 4 || k === 10 : k % 4 === 0;
        if (space !== gaps[from + k]! > 0) return false;
      }
      return true;
    };

    // 737 in $1,737 or $737.00, and 1228 in 12:28, are a price's digits or a time's.
    const inPrice = (from: number, end: number): boolean => {
      let left = starts[from]!;
      let right = ends[end - 1]!;
      while (left > 0 && starts[from]! - left < 16 && /[\d.,:]/.test(text[left - 1]!)) left--;
      while (right < text.length && right - ends[end - 1]! < 16 && /[\d.,:]/.test(text[right]!)) right++;
      const token = text.slice(left, right);
      // With a slash or a dash and another number beside it, it is part of a date: `12 / 28,737`.
      if (/\d ?[/-] ?$/.test(text.slice(Math.max(0, left - 4), left)) || /^ ?[/-] ?\d/.test(text.slice(right, right + 4))) return false;
      return /^[.,:]*(?:\d{1,3}(?:,\d{3})+(?:\.\d\d)?|\d{1,7}\.\d\d|\d{1,2}:\d\d(?::\d\d)?)[.,:]*$/.test(token);
    };

    // Known numbers from here to where a number ends. Several can be run together, a
    // date and a code say, and then each has to be known.
    // Lookups left. A page that repeats what was typed, over and over, could otherwise
    // hold this process for many seconds. Past the end, all digits are hidden.
    let work = 3_000_000;
    const followed = new Map<number, boolean>();
    const follow = (from: number, depth: number): boolean => {
      const key = from * 4 + depth;
      const before = followed.get(key);
      if (before !== undefined) return before;
      if (!wanted.heads.has(digits.slice(from, from + 3))) return false;
      let longest = 0;
      for (const length of wanted.lengths) {
        const end = from + length;
        if (end > reach[from]! || --work < 0) break;
        if (!wanted.numbers.has(digits.slice(from, end))) continue;
        const ended = end === digits.length || gaps[end]! > 0;
        if (ended ? length <= 4 && inPrice(from, end) : depth === 0 || !follow(end, depth - 1)) continue;
        longest = end;
      }
      const found = longest > 0;
      if (found) ranges.push([starts[from]!, ends[longest - 1]!, false]);
      followed.set(key, found);
      return found;
    };

    // Where a card ended, which is where another number may begin.
    const afterCard = new Set<number>();
    for (let i = 0; i < digits.length; i++) {
      const alone = gaps[i]! > 0;
      for (const length of lengthsOf(digits, i)) {
        const end = i + length;
        if (end > reach[i]! || !grouped(i, end) || !checks(digits, i, length)) continue;
        // One that begins or ends inside another number is a coincidence, unless it
        // is run together with something at its other end. Short ones always are.
        const whole = alone && runEnd[end - 1] === end;
        const solid = end <= runEnd[i]! && length >= 15 && (alone || end === runEnd[i]);
        if (!whole && !solid && !printed(i, length)) continue;
        ranges.push([starts[i]!, ends[end - 1]!, true]);
        afterCard.add(end);
      }
      // A long number that was typed is no coincidence anywhere.
      if (wanted.heads.has(digits.slice(i, i + 3))) {
        for (const length of wanted.lengths) {
          const end = i + length;
          if (end > reach[i]! || --work < 0) break;
          if (length < 13 || !wanted.numbers.has(digits.slice(i, end))) continue;
          ranges.push([starts[i]!, ends[end - 1]!, false]);
          afterCard.add(end);
        }
      }
      if (alone || afterCard.has(i)) follow(i, 3);
      if (work < 0) {
        ranges.push([starts[i]!, ends[ends.length - 1]!, false]);
        break;
      }
    }
  };
  scan(false);
  if (text.includes("%")) scan(true);

  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Range[] = [];
  for (const [start, end, card] of ranges) {
    const last = merged[merged.length - 1];
    if (last && start < last[1]) {
      last[1] = Math.max(last[1], end);
      last[2] ||= card;
    } else {
      merged.push([start, end, card]);
    }
  }
  return merged;
}

const NOTHING = known([]);

/** `text` with a word in place of every number {@link hiddenRanges} finds. */
export function hideNumbers(text: string, wanted: Known = NOTHING): string {
  let out = "";
  let from = 0;
  for (const [start, end, card] of hiddenRanges(text, wanted)) {
    out += text.slice(from, start) + (card ? "[card number hidden]" : "[hidden]");
    from = end;
  }
  return out + text.slice(from);
}

/** `- role "name" [attribute]…`, then whatever the page put after it. */
const LINE = /^(\s*- '?[/\w]+)( "(?:[^"\\]|\\.)*")?((?: \[[^\]]*\])*)(.*)$/s;
const REF = / \[ref=(?:f\d+)?e\d+\]/;

/** The same for a snapshot, whose refs have to come through whole. */
export function hideInSnapshot(snapshot: string, wanted: Known = NOTHING): string {
  return hideFieldValues(snapshot)
    .split("\n")
    .map((line) => {
      const parts = LINE.exec(line);
      if (!parts) return hideNumbers(line, wanted);
      const [, role, name = "", attributes = "", rest = ""] = parts;
      const ref = REF.exec(attributes)?.[0] ?? "";
      const [before = "", after = ""] = ref ? attributes.split(ref, 2) : [attributes];
      return role + hideNumbers(name, wanted) + hideNumbers(before, wanted) + ref + hideNumbers(after, wanted) + hideNumbers(rest, wanted);
    })
    .join("\n");
}

// ---- what was typed -----------------------------------------------------------

const MAX_REMEMBERED = 200;
const MAX_DIGITS = 40;

/**
 * The numbers typed in one session, so the page can be stopped from repeating
 * them. In memory only, and gone with the session.
 */
export class TypedNumbers {
  private readonly numbers = new Set<string>();
  /** One- and two-digit entries in a row: a code typed a box at a time. */
  private run: string[] = [];

  add(text: string): void {
    const groups = digitGroups(text);
    if (groups.length === 0) return;
    const all = groups.join("");
    const solid = text.replace(/\s/g, "").length;
    // Mostly digits is one number, a phone's or a date's, however it is punctuated.
    if (all.length * 2 >= solid) this.remember(all);
    // Text can also hold several: a card, its expiry and its code in one field.
    for (const group of groups) if (groups.length === 1 || !/^(?:19|20)\d\d$/.test(group)) this.remember(group);

    // An expiry date is printed with either year.
    const expiry = /^\s*(\d\d)\s*[/-]?\s*(?:20)?(\d\d)\s*$/.exec(text);
    if (expiry && Number(expiry[1]) >= 1 && Number(expiry[1]) <= 12) {
      this.remember(`${expiry[1]}${expiry[2]}`);
      this.remember(`${expiry[1]}20${expiry[2]}`);
    }

    if (all.length <= 2 && all.length === solid) {
      this.run = [...this.run, all].slice(-8);
      for (let n = 2; n <= this.run.length; n++) this.remember(this.run.slice(-n).join(""));
    } else {
      this.run = [];
    }
  }

  known(): Known {
    return known(this.numbers);
  }

  private remember(number: string): void {
    if (number.length < 3 || number.length > MAX_DIGITS) return;
    // Last again if it was there, and the oldest goes: a code is typed at the end.
    this.numbers.delete(number);
    this.numbers.add(number);
    if (this.numbers.size > MAX_REMEMBERED) this.numbers.delete(this.numbers.values().next().value!);
  }
}

function digitGroups(text: string): string[] {
  const ascii = text.normalize("NFKC").replace(/[\u0660-\u0669\u06f0-\u06f9\u0966-\u096f]/g, (c) => {
    const code = c.charCodeAt(0);
    return String(code - (code >= 0x966 ? 0x966 : code >= 0x6f0 ? 0x6f0 : 0x660));
  });
  return (ascii.match(/\d+/g) ?? []).slice(0, 200);
}

// ---- pictures -------------------------------------------------------------------

/** Every field a person can type into. Buttons, boxes and sliders stay visible. */
export const MASKED_FIELDS =
  "input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit])" +
  ":not([type=reset]):not([type=image]):not([type=range]):not([type=color]):not([type=hidden]), " +
  "textarea, [contenteditable]:not([contenteditable=false]), " +
  "[role=textbox], [role=searchbox], [role=spinbutton], [role=combobox]:not(select)";

/**
 * Lays a grey box over every text field in this document, and every number that
 * {@link hiddenRanges} finds, by the text's own rectangles and not its element's,
 * which the text can overflow. SELF-CONTAINED, for the same reason.
 *
 * Returns what it covered, as a string. Called again with `draw` false after the
 * picture is taken, it says whether the covers were still in the right place.
 */
export function coverNumbers(draw: boolean, fields: string, numbers: string[], build: typeof known, find: typeof hiddenRanges): string {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const { document, innerWidth, innerHeight, performance } = globalThis as any;
  const wanted = build(numbers);
  const boxes: any[] = [];
  const range = document.createRange();
  // Text nodes side by side read as one: a framework writes `12`, `/` and `28`.
  const search = (nodes: any[]): void => {
    if (nodes.length === 0) return;
    const text = nodes.map((n) => n.data).join("");
    const place = (offset: number, end: boolean): [any, number] => {
      let left = offset;
      for (const node of nodes) {
        if (left < node.data.length || (end && left === node.data.length)) return [node, left];
        left -= node.data.length;
      }
      const last = nodes[nodes.length - 1];
      return [last, last.data.length];
    };
    // A line break in the source is drawn as a space.
    for (const [start, end] of find(text.replace(/[\n\r]/g, " "), wanted)) {
      range.setStart(...place(start, false));
      range.setEnd(...place(end, true));
      boxes.push(...range.getClientRects());
    }
  };
  const walk = (root: any): void => {
    const walker = document.createTreeWalker(root, 5 /* elements and text */);
    let beside: any[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType === 3) {
        if (beside.length > 0 && beside[0].parentNode !== node.parentNode) {
          search(beside);
          beside = [];
        }
        beside.push(node);
        continue;
      }
      search(beside);
      beside = [];
      if (node.shadowRoot) walk(node.shadowRoot);
      if (node.matches(fields)) boxes.push(node.getBoundingClientRect());
      // Text a control draws itself.
      const drawn: string[] =
        node.localName === "select"
          ? [...(node.size > 1 || node.multiple ? node.options : node.selectedOptions)].map((o: any) => o.text)
          : node.localName === "input" && /^(?:button|submit|reset)$/.test(node.type)
            ? [node.value]
            : node.localName === "img"
              ? [node.alt]
              : [];
      if (drawn.some((text) => find(text, wanted).length > 0)) boxes.push(node.getBoundingClientRect());
    }
    search(beside);
  };
  walk(document);
  const seen = boxes.filter((b) => b.width > 0 && b.height > 0 && b.right > 0 && b.bottom > 0 && b.left < innerWidth && b.top < innerHeight);
  const old = document.querySelectorAll("[data-strad-cover]");
  // The document's own start time tells it from the next one at the same address.
  const covered = [performance.timeOrigin, ...seen.flatMap((b) => [b.left, b.top, b.width, b.height].map(Math.round))].join();
  if (!draw) {
    if (seen.length === 0) return covered;
    const area = old[0]?.getBoundingClientRect();
    const shown = area && old[0].checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const whole = shown && area.left <= 0 && area.top <= 0 && area.right >= innerWidth - 1 && area.bottom >= innerHeight - 1;
    return whole && seen.length <= 5_000 ? covered : "uncovered";
  }
  for (const layer of old) layer.remove();
  if (seen.length === 0) return covered;
  const layer = document.createElement("div");
  layer.setAttribute("data-strad-cover", "");
  // In the top layer, so that a dialog on the page is not above it.
  layer.setAttribute("popover", "manual");
  layer.setAttribute("aria-hidden", "true");
  // The boxes are measured on the screen, so the page's own zoom must not apply.
  const zoom = 1 / (document.documentElement.currentCSSZoom || 1);
  const style = `all:initial;display:block;position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;overflow:hidden;z-index:2147483647;zoom:${zoom}`;
  layer.style.cssText = style.replaceAll(";", "!important;") + "!important";
  // Out of reach of the page's own styles.
  const inside = layer.attachShadow({ mode: "closed" });
  for (const b of seen.slice(0, 5_000)) {
    const box = document.createElement("div");
    box.style.cssText = `all:initial;position:absolute;background:#808080;left:${b.left - 2}px;top:${b.top - 2}px;width:${b.width + 4}px;height:${b.height + 4}px`;
    inside.append(box);
  }
  document.documentElement.append(layer);
  layer.showPopover?.();
  return covered;
  /* eslint-enable @typescript-eslint/no-explicit-any */
}
