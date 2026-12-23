import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';
import type { ClientFactory } from '../server.js';

const PARAM_DESCRIPTIONS = {
  channel_id:
    'The channel ID the message is pinned in (e.g., "C1234567890"). ' +
    'Get channel IDs using the slack_get_channels tool.',
  message_ts:
    'The timestamp of the pinned message (e.g., "1234567890.123456"). ' +
    'slack_list_pins shows it as "ts".',
} as const;

export const UnpinMessageSchema = z.object({
  channel_id: z.string().min(1).describe(PARAM_DESCRIPTIONS.channel_id),
  message_ts: z.string().min(1).describe(PARAM_DESCRIPTIONS.message_ts),
});

const TOOL_DESCRIPTION = `Remove a pin from a message in a Slack channel. The message itself is not deleted.

Can remove a pin somebody else added, so check slack_list_pins first when it is not your own.

**Returns:**
- Confirmation that the message is not pinned, and whether this call removed the pin or there was none

**Example:**
\`\`\`
Message unpinned.

Channel: C1234567890
Message: 1234567890.123456
\`\`\`

**Use cases:**
- Take down a pin that is out of date
- Replace a pinned reference: unpin the old message, then slack_pin_message the new one

**Note:** Unpinning a message that is not pinned is not an error. Needs the OAuth scope pins:write.`;

export function unpinMessageTool(server: Server, clientFactory: ClientFactory) {
  return {
    name: 'slack_unpin_message',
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
        const parsed = UnpinMessageSchema.parse(args);
        const { changed } = await clientFactory().unpinMessage(
          parsed.channel_id,
          parsed.message_ts
        );

        return {
          content: [
            {
              type: 'text',
              text:
                // A mistyped ts lands here too, so the no-op says how to check.
                `${
                  changed
                    ? 'Message unpinned.'
                    : 'Message was not pinned; nothing changed. If you expected a pin, check the ts with slack_list_pins.'
                }\n\n` +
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
              text: `Error unpinning message: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    },
  };
}
