import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';
import type { ClientFactory } from '../server.js';
import type { PinnedItem } from '../types.js';
import { tsToIso } from './time-bounds.js';

/** Characters of a pinned message shown. A channel can hold many long pins. */
export const PIN_PREVIEW_CHARS = 500;

const PARAM_DESCRIPTIONS = {
  channel_id:
    'The channel ID to list pins for (e.g., "C1234567890"). ' +
    'Get channel IDs using the slack_get_channels tool.',
} as const;

export const ListPinsSchema = z.object({
  channel_id: z.string().min(1).describe(PARAM_DESCRIPTIONS.channel_id),
});

const TOOL_DESCRIPTION = `List everything pinned in a Slack channel.

**Returns, per pinned message:**
- ts (pass it to slack_unpin_message as message_ts), and thread_ts when it is a thread reply
- who wrote it, who pinned it, and when it was pinned
- the text, cut at ${PIN_PREVIEW_CHARS} characters
- a permalink a human can click

**Example:**
\`\`\`
# Pins in C1234567890 — 1

📌 ts: 1234567890.123456 — by U0123
   pinned by U0456 at 2026-10-28T15:10:24.000Z
   Deploy runbook: https://example.com/runbook
   permalink: https://example.slack.com/archives/C1234567890/p1234567890123456
\`\`\`

**Use cases:**
- Find a channel's reference messages (runbooks, decisions, links)
- Check whether a message is pinned before pinning or unpinning it

**Note:** Needs the OAuth scope pins:read.`;

function formatPin(item: PinnedItem): string {
  const pinned =
    `   pinned${item.created_by ? ` by ${item.created_by}` : ''}` +
    `${item.created ? ` at ${tsToIso(item.created)}` : ''}\n`;

  const msg = item.message;
  if (!msg) {
    // Files can no longer be pinned, but one pinned long ago is still listed.
    const name = item.file?.name || item.file?.title;
    return `📌 ${item.type}${name ? `: ${name}` : ''}${item.file ? ` — id: ${item.file.id}` : ''}\n${pinned}`;
  }

  const author = msg.user ?? msg.bot_id;
  const reply = msg.thread_ts && msg.thread_ts !== msg.ts ? ` (reply in thread ${msg.thread_ts})` : '';
  let out = `📌 ts: ${msg.ts}${reply}${author ? ` — by ${author}` : ''}\n${pinned}`;

  const text = msg.text ?? '';
  if (text) {
    const cut = text.length > PIN_PREVIEW_CHARS;
    // Drops half an emoji left by a cut through a surrogate pair.
    const head = text.slice(0, PIN_PREVIEW_CHARS).replace(/[\uD800-\uDBFF]$/, '');
    const shown = cut ? `${head}… [cut, ${text.length} characters]` : text;
    out += `   ${shown.replace(/\n/g, '\n   ')}\n`;
  } else {
    out += '   (no text: an attachment, file or blocks only)\n';
  }
  if (msg.permalink) out += `   permalink: ${msg.permalink}\n`;
  return out;
}

export function listPinsTool(server: Server, clientFactory: ClientFactory) {
  return {
    name: 'slack_list_pins',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object' as const,
      properties: {
        channel_id: { type: 'string', description: PARAM_DESCRIPTIONS.channel_id },
      },
      required: ['channel_id'],
    },
    handler: async (args: unknown) => {
      try {
        const parsed = ListPinsSchema.parse(args);
        const pins = await clientFactory().listPins(parsed.channel_id);

        const text =
          pins.length === 0
            ? `Nothing is pinned in ${parsed.channel_id}.`
            : `# Pins in ${parsed.channel_id} — ${pins.length}\n\n${pins.map(formatPin).join('\n')}`;
        return { content: [{ type: 'text', text }] };
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error listing pins: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    },
  };
}
