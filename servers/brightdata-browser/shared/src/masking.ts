/**
 * What a page may say back.
 *
 * An agent types into this browser, and what it types can be a card number. A
 * page shows a field's value back in two places: the accessibility snapshot,
 * where it is text, and a screenshot. Both leave here as a tool result, and a
 * tool result is kept in the caller's transcript. So:
 *
 *  - the value of every text field is left out of the snapshot, whoever put it
 *    there ({@link hideFieldValues});
 *  - anything that reads as a payment card number is replaced wherever it
 *    appears in text ({@link hideCardNumbers});
 *  - in a screenshot, text fields and card-like numbers are painted over
 *    (`MASKED_FIELDS` and `CARD_LIKE_TEXT`, used by `tools.ts`).
 *
 * What this does not cover is a page that repeats a short value outside a field:
 * a security code drawn on a picture of the card, say.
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

/** 13 to 19 digits, with a single space, dash, `+` or `%20` allowed between any two. */
const CARD_CANDIDATE = /(?<!\d)\d(?:(?:[ \u00a0+-]|%20)?\d){12,18}(?!\d)/g;

/** Replaces every run of digits that has a card number's length, first digit and checksum. */
export function hideCardNumbers(text: string): string {
  return text.replace(CARD_CANDIDATE, (run) => {
    const digits = run.replace(/%20/g, "").replace(/\D/g, "");
    return /^[2-6]/.test(digits) && luhn(digits) ? "[card number hidden]" : run;
  });
}

/** Every field a person can type into. Buttons, boxes and sliders stay visible. */
export const MASKED_FIELDS =
  "input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit])" +
  ":not([type=reset]):not([type=image]):not([type=range]):not([type=color]), " +
  "textarea, [contenteditable]:not([contenteditable=false]), [role=textbox]";

/** Text on the page that is long enough to be a card number, checksum or not. */
export const CARD_LIKE_TEXT = /\d(?:[ \u00a0-]?\d){12,18}/;
