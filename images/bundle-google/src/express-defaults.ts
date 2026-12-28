import type { ErrorRequestHandler, NextFunction, RequestHandler } from "express";

/**
 * `req.body` is `{}` until something parses one. Express leaves it undefined on
 * a request with no body, and the MCP SDK reads an undefined body off the
 * socket itself, outside the parser's `limit`.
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
 * body-parser puts the raw request body on its errors (`err.body`), and here
 * that body is a tool call's arguments. This passes Express a copy with the
 * stack and the status only. The answer to the caller is Express's own.
 */
export function stripError(): ErrorRequestHandler {
  return (err: unknown, _req, _res, next: NextFunction) => {
    next(bareError(err));
  };
}

function bareError(err: unknown): Error {
  const bare: Error & { status?: number } = new Error("request failed");
  if (err instanceof Error) {
    bare.name = err.name;
    bare.message = err.message;
    bare.stack = err.stack;
    const { status } = err as { status?: unknown };
    if (typeof status === "number") bare.status = status;
  }
  return bare;
}
