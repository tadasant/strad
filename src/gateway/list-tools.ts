import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  ListToolsResultSchema,
  type ListToolsResult,
} from "@modelcontextprotocol/sdk/types.js";

/**
 * A plain `tools/list` request. Use this, and NOT the SDK's
 * `client.listTools()`, on every `Client` strad holds.
 *
 * The SDK's helper also compiles a validator for every tool's `outputSchema`,
 * with an Ajv instance that lives as long as the `Client` and caches each
 * compiled schema under the schema OBJECT. Every listing parses new objects, so
 * on a connection kept for hours the cache only grows, and the compile blocks
 * the event loop. One upstream tool with a 42 KB `outputSchema` cost about
 * 740 KB and 250 ms per listing, and the reachability prober lists every slug
 * every minute: that was core's heap leak (#619). A console `Client` lives for
 * one request, so it leaks nothing, but the compile would still stall `/mcp`.
 *
 * The price is that the SDK's `callTool` has no validator to check a result
 * against: strad relays `structuredContent` as the upstream sent it, beside the
 * `outputSchema` it listed, and validating it is left to the client.
 */
export function requestToolList(
  client: Client,
  options?: RequestOptions,
): Promise<ListToolsResult> {
  return client.request(
    { method: "tools/list", params: {} },
    ListToolsResultSchema,
    options,
  );
}
