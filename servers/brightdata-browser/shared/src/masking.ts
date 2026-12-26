/**
 * What a page may say back.
 *
 * An agent types into this browser, and what it types can be a card number. A
 * page shows it back as text and in a screenshot, and both leave here as a tool
 * result, which is kept in the caller's transcript. So:
 *
 *  - the value on a text field's own line is left out of the snapshot, whoever
 *    put it there ({@link hideFieldValues});
 *  - a NUMBER that was typed, or that a field holds, is hidden wherever the page
 *    repeats it: a label's name, the next page, the address ({@link Hider}). So
 *    is everything in a field the snapshot does not show as one. Words are not,
 *    or a search would hide its own results;
 *  - anything that reads as a payment card number is hidden too, typed here or not
 *    ({@link hideCardNumbers});
 *  - a screenshot has the same things painted over (`tools.ts`).
 *
 * What this does not cover is a number the page splits between elements, or draws
 * as a picture.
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

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** What a site may put between a card's digits. Never a line break. */
const GAP = "(?:[ \\t.,_+\\-\\u00a0\\u2000-\\u200f\\u202f]|%20){0,3}";
const DIGIT_RUN = new RegExp(`\\d(?:${GAP}\\d){12,}`, "g");

/** The first digits and lengths card networks issue. */
const CARD_KINDS: [RegExp, number[]][] = [
  [/^4/, [19, 16, 13]],
  [/^(?:5[1-5]|2(?:2[2-9]|[3-6]\d|7[01]|720))/, [16]],
  [/^3[47]/, [15]],
  [/^3(?:0[0-5]|[689])/, [14, 16]],
  [/^35/, [16]],
  [/^6(?:011|4[4-9]|5)/, [16, 19]],
  [/^62/, [16, 17, 18, 19]],
];

/**
 * Hides every card number: digits with a network's prefix and length, and the
 * right checksum. Looked for at every position in a run of digits, because a site
 * prints the expiry date or a security code right after the number.
 */
export function hideCardNumbers(text: string): string {
  return text.replace(DIGIT_RUN, (run) => {
    const at: number[] = [];
    for (let i = 0; i < run.length; i++) {
      if (run.startsWith("%20", i)) i += 2;
      else if (run[i]! >= "0" && run[i]! <= "9") at.push(i);
    }
    const digits = at.map((i) => run[i]).join("");
    let out = "";
    let from = 0;
    for (let i = 0; i < at.length; ) {
      const rest = digits.slice(i);
      const lengths = CARD_KINDS.filter(([prefix]) => prefix.test(rest)).flatMap(([, l]) => l);
      const length = lengths.find((l) => rest.length >= l && luhn(rest.slice(0, l)));
      if (length === undefined) {
        i++;
        continue;
      }
      out += `${run.slice(from, at[i])}[card number hidden]`;
      from = at[i + length - 1]! + 1;
      i += length;
    }
    return out + run.slice(from);
  });
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

/** Three characters or more, and at least half of them digits: a code, a date, a phone or card number. */
export function isNumber(value: string): boolean {
  const solid = value.replace(/\s/g, "");
  const digits = solid.replace(/\D/g, "").length;
  return digits >= 3 && digits * 2 >= solid.length;
}

/** Finds a value however a site spaces and punctuates it, or puts it in an address. */
function patternFor(value: string): RegExp | null {
  const digits = value.replace(/\D/g, "");
  const number = isNumber(value);
  const parts = number && digits.length >= 5 ? [...digits] : (value.match(/[\p{L}\p{N}]+/gu) ?? []);
  if (parts.length === 0) return null;
  const loose = parts.join("[^\\p{L}\\p{N}\\n]{0,4}");
  const encoded = escapeRegExp(encodeURIComponent(value.replace(/\p{Cs}/gu, "")));
  const either = `(?:${loose}|${encoded})`;
  return new RegExp(number ? `(?<![\\p{L}\\p{N}])${either}(?![\\p{L}\\p{N}])` : either, "gu");
}

/** What the fields on the page hold, sorted by how widely it has to be hidden. */
export interface FieldText {
  /** Hidden only if it is a number: the field's own line is hidden anyway. */
  values: string[];
  /** Hidden whatever it is: the snapshot does not show these fields as fields. */
  always: string[];
}

/** The parts of a snapshot line that are the snapshot's own words and never the page's. */
const OWN_WORDS =
  /^\s*- '?[/\w]+|\[(?:ref=(?:f\d+)?e\d+|level=\d|checked(?:=mixed)?|pressed(?:=mixed)?|selected|active|disabled|expanded|cursor=pointer)\]/g;

export class Hider {
  /** The numbers, which a picture of the page has to have covered as well. */
  readonly numbers: RegExp[];
  private readonly all: RegExp[];

  constructor(typed: Iterable<string>, fields: FieldText = { values: [], always: [] }) {
    const compile = (values: string[]) => values.map(patternFor).filter((p) => p !== null);
    this.numbers = compile([...new Set([...typed, ...fields.values].filter(isNumber))]);
    // In pieces, so that a page wrapping a long text differently is still matched.
    const pieces = fields.always.flatMap((text) => text.split("\n").flatMap((line) => line.match(/(?:\S+\s*){1,12}/g) ?? []));
    this.all = [...this.numbers, ...compile([...new Set(pieces.map((p) => p.trim()).filter((p) => p.length >= 3))].slice(0, 300))];
  }

  /** For an address, a title or a message. */
  text(text: string): string {
    return this.all.reduce((t, pattern) => t.replace(pattern, "[hidden]"), hideCardNumbers(text));
  }

  /** For a snapshot, whose refs and roles have to come through whole. */
  snapshot(snapshot: string): string {
    return hideFieldValues(snapshot)
      .split("\n")
      .map((line) => {
        let out = "";
        let from = 0;
        for (const own of line.matchAll(OWN_WORDS)) {
          out += this.text(line.slice(from, own.index)) + own[0];
          from = own.index + own[0].length;
        }
        return out + this.text(line.slice(from));
      })
      .join("\n");
  }
}

/** Every field a person can type into. Buttons, boxes and sliders stay visible. */
export const MASKED_FIELDS =
  "input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit])" +
  ":not([type=reset]):not([type=image]):not([type=range]):not([type=color]):not([type=hidden]), " +
  "textarea, [contenteditable]:not([contenteditable=false]), " +
  "[role=textbox], [role=searchbox], [role=spinbutton], [role=combobox]:not(select)";

/** Text on the page that is long enough to be a card number, checksum or not. */
export const CARD_LIKE_TEXT = /\d(?:[\s.,_\-\u00a0\u2000-\u200f\u202f]{0,3}\d){12,}/;
