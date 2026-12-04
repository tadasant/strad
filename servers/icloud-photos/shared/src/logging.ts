/**
 * stderr only, and NEVER a password, a code, a cookie, a token or a photo.
 *
 * The bundle's stdout/stderr stream is not shipped anywhere — a line here is
 * for a human reading container output. Much of the text these functions
 * carry is an error Apple wrote, so `redact` runs over every line and over
 * every error a tool returns, and `scrub` additionally removes the literal
 * values this process holds (the Apple ID password above all).
 */

const PREFIX = "[icloud-photos]";

const SECRET_SHAPES: RegExp[] = [
  /-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g,
  // Session tokens, trust tokens, cookie values, signed download URLs.
  /[A-Za-z0-9+/=_~.%-]{40,}/g,
  /https:\/\/[^\s"']*icloud-content\.com[^\s"']*/g,
];

const literals = new Set<string>();

/** Register a value that must never appear in a log line or a tool result. */
export function registerSecret(value: string | undefined): void {
  if (value && value.length >= 4) literals.add(value);
}

export function redact(message: string): string {
  let text = message;
  for (const literal of literals) text = text.split(literal).join("[redacted]");
  return SECRET_SHAPES.reduce((acc, shape) => acc.replace(shape, "[redacted]"), text);
}

export function logInfo(message: string): void {
  console.error(`${PREFIX} ${redact(message)}`);
}

export function logWarning(message: string): void {
  console.error(`${PREFIX} WARN ${redact(message)}`);
}

export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
