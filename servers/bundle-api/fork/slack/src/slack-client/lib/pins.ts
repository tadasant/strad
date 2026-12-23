import type { PinnedItem } from '../../types.js';
import { slackApiError } from './slack-error.js';

interface PinsResponse {
  ok: boolean;
  items?: PinnedItem[];
  error?: string;
  needed?: string;
}

/**
 * Unwraps one `pins.*` response: the body, or a throw that names the scope.
 *
 * `scope` is what the method needs, for a `missing_scope` that arrives without
 * Slack's own `needed` field. The remedy is always "add this scope", so the
 * error never leaves it out. `settled` is the errors that mean the message is
 * already in the state the caller asked for; those come back as data.
 */
async function unwrap(
  response: Response,
  method: string,
  scope: string,
  settled: readonly string[] = []
): Promise<PinsResponse> {
  if (!response.ok) {
    throw new Error(`Slack request failed on ${method}: ${response.status} ${response.statusText}`);
  }
  const data = (await response.json()) as PinsResponse;
  if (data.ok || settled.includes(data.error ?? '')) return data;
  throw slackApiError(
    method,
    data.error === 'missing_scope' ? { ...data, needed: data.needed || scope } : data
  );
}

function post(
  baseUrl: string,
  headers: Record<string, string>,
  method: string,
  channel: string,
  timestamp: string
): Promise<Response> {
  return fetch(`${baseUrl}/${method}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ channel, timestamp }),
  });
}

/** `pins.add`. `changed` is false when the message was already pinned. */
export async function pinMessage(
  baseUrl: string,
  headers: Record<string, string>,
  channelId: string,
  timestamp: string
): Promise<{ changed: boolean }> {
  const response = await post(baseUrl, headers, 'pins.add', channelId, timestamp);
  const data = await unwrap(response, 'pins.add', 'pins:write', ['already_pinned']);
  return { changed: data.ok };
}

/** `pins.remove`. `changed` is false when the message was not pinned. */
export async function unpinMessage(
  baseUrl: string,
  headers: Record<string, string>,
  channelId: string,
  timestamp: string
): Promise<{ changed: boolean }> {
  const response = await post(baseUrl, headers, 'pins.remove', channelId, timestamp);
  const data = await unwrap(response, 'pins.remove', 'pins:write', ['no_pin', 'not_pinned']);
  return { changed: data.ok };
}

/** `pins.list`. The method has no paging: one call is every pin. */
export async function listPins(
  baseUrl: string,
  headers: Record<string, string>,
  channelId: string
): Promise<PinnedItem[]> {
  const params = new URLSearchParams({ channel: channelId });
  const response = await fetch(`${baseUrl}/pins.list?${params}`, { method: 'GET', headers });
  return (await unwrap(response, 'pins.list', 'pins:read')).items ?? [];
}
