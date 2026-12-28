import type { Request } from "express";

/**
 * One named path parameter as a string, `""` when the route has none by that name.
 *
 * Express types every parameter `string | string[]`, because a wildcard
 * segment (`*rest`) arrives as an array. No strad route has a wildcard, so an
 * array here is a parameter that names nothing, and it reads as absent.
 */
export function param(req: Request, name: string): string {
  const value = req.params[name];
  return typeof value === "string" ? value : "";
}
