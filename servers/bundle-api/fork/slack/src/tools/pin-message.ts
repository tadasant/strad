import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';
import type { ClientFactory } from '../server.js';

const PARAM_DESCRIPTIONS = {
  channel_id:
    'The channel ID where the message exists (e.g., "C1234567890"). ' +
    'Get channel IDs using the slack_get_channels tool.',
  message_ts:
    'The timestamp of the message to pin (e.g., "1234567890.123456"). ' +
    'This is shown as "ts" in message outputs.',
} as const;

export const PinMessageSchema = z.object({
  channel_id: z.string().min(1).describe(PARAM_DESCRIPTIONS.channel_id),
  message_ts: z.string().min(1).describe(PARAM_DESCRIPTIONS.message_ts),
});

const TOOL_DESCRIPTION = `Pin a message to its Slack channel, so everyone in the channel can find it under Pins.

The pin is visible to the whole channel.

**Returns:**
- Confirmation that the message is pinned, and whether this call pinned it or it was pinned already

**Example:**
\`\`\`
Message pinned.

Channel: C1234567890
Message: 1234567890.123456
\`\`\`

**Use cases:**
- Pin a reference message you just posted (pass the ts slack_post_message returned)
- Keep a decision, a link or a runbook easy to find

**Note:** Pinning a message that is already pinned is not an error. Undo with slack_unpin_message; see what is pinned with slack_list_pins. Needs the OAuth scope pins:write.`;

export function pinMessageTool(server: Server, clientFactory: ClientFactory) {
  return {
    name: 'slack_pin_message',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object' as const,
      properties: {
        channel_id: { type: 'string', description: PARAM_DESCRIPTIONS.channel_id },
        message_ts: { type: 'string', description: PARAM_DESCRIPTIONS.message_ts },
      },
      required: ['channel_id', 'message_ts'],
    },
    handler: async (args: unknown) => {
      try {
        const parsed = PinMessageSchema.parse(args);
        const { changed } = await clientFactory().pinMessage(parsed.channel_id, parsed.message_ts);

        return {
          content: [
            {
              type: 'text',
              text:
                `${changed ? 'Message pinned.' : 'Message was already pinned; nothing changed.'}\n\n` +
                `Channel: ${parsed.channel_id}\n` +
                `Message: ${parsed.message_ts}`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error pinning message: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    },
  };
}
