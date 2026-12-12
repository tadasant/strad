/**
 * The per-person half of a Google door.
 *
 * `hostedDomain` admits every member of a Workspace. On a Workspace that also
 * holds seat accounts for agents and tools, that is more people than should
 * hold the console's roles or an `/mcp` grant. `allowedEmails` narrows a door
 * to named accounts, checked AFTER the `hd` test, never instead of it: an
 * address on the list still has to be a verified member of the Workspace.
 *
 * Unset means no narrowing, which is the behaviour every deployment had before
 * the field existed. An empty list is refused by the schema rather than read as
 * "nobody", because a door that admits nobody is a lockout, not a policy.
 *
 * Compared case-folded. Google returns the address as the account spells it,
 * and an operator who writes `Someone@example.com` must not lock that person
 * out.
 */

/** The configured list as a set, or null when the door is not narrowed. */
export function emailAllowlist(
  list: readonly string[] | undefined,
): ReadonlySet<string> | null {
  if (list === undefined) return null;
  return new Set(list.map((e) => e.trim().toLowerCase()));
}

/** True when `email` may pass a door whose allowlist is `allow`. */
export function emailAllowed(
  allow: ReadonlySet<string> | null,
  email: string | undefined,
): boolean {
  if (allow === null) return true;
  if (typeof email !== "string" || email === "") return false;
  return allow.has(email.trim().toLowerCase());
}
