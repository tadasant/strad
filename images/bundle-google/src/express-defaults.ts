// GENERATED — DO NOT EDIT.
// Vendored from src/http/express-defaults.ts by `npm run expressdefaults:sync`.
// Edit the source, run the sync, and commit both. CI fails if these drift.
import type { ErrorRequestHandler, RequestHandler } from "express";

/**
 * The two Express defaults no strad process takes. Core, the bundle host and
 * bundle-google each run an Express app, so this file is vendored into the
 * other two (`npm run expressdefaults:sync`).
 */

/**
 * `req.body` is `{}` until something parses one.
 *
 * Express leaves it undefined on a request with no body, or with a type no
 * parser takes. Core's routes read fields straight off it and refuse a missing
 * one with their own 400, which a TypeError would turn into a 500. The MCP SDK
 * reads an undefined body off the socket itself, outside the parser's `limit`.
 * Mounted right after the JSON parser.
 */
export function defaultBody(): RequestHandler {
  return (req, _res, next) => {
    req.body ??= {};
    next();
  };
}

/**
 * The last handler in the app: what an error carries stops here.
 *
 * Express answers an error nothing else handled, and logs the WHOLE object.
 * body-parser puts the raw request body on its errors (`err.body`), and V8
 * quotes the text around a syntax error in its message. That body is a
 * credential on core's deposit route and a tool call's arguments on a mount.
 * So Express gets a copy with the stack and the status only, and for a body
 * that did not parse, a fixed line instead of the stack.
 */
export function stripError(): ErrorRequestHandler {
  return (err: unknown, _req, _res, next) => {
    next(bareError(err));
  };
}

function bareError(err: unknown): Error {
  const bare: Error & { status?: number } = new Error("request failed");
  if (!(err instanceof Error)) return bare;
  const { status, type } = err as { status?: unknown; type?: unknown };
  if (typeof status === "number") bare.status = status;
  if (type === "entity.parse.failed") {
    bare.message = "the request body did not parse";
    bare.stack = `${err.name}: ${bare.message}`;
  } else {
    bare.name = err.name;
    bare.message = err.message;
    bare.stack = err.stack;
  }
  return bare;
}
