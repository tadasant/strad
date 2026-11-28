import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';
import type { ClientFactory } from '../server.js';
import { formatMessageExtras } from './format-message-extras.js';

const PARAM_DESCRIPTIONS = {
  channel_id:
    'The channel ID where the thread exists (e.g., "C1234567890"). ' +
    'Get channel IDs using the slack_get_channels tool.',
  thread_ts:
    'The timestamp of the parent message that started the thread (e.g., "1234567890.123456"). ' +
    'This is shown as "ts" in message outputs.',
  reply_limit:
    'Maximum number of replies to return. Default: 50. Maximum: 200. ' +
    'The parent message is always included.',
  cursor:
    'Continue a long thread: pass the next_cursor value from a previous call with the same ' +
    'channel_id and thread_ts.',
} as const;

export const GetThreadSchema = z.object({
  channel_id: z.string().min(1).describe(PARAM_DESCRIPTIONS.channel_id),
  thread_ts: z.string().min(1).describe(PARAM_DESCRIPTIONS.thread_ts),
  reply_limit: z.number().min(1).max(200).default(50).describe(PARAM_DESCRIPTIONS.reply_limit),
  cursor: z.string().min(1).optional().describe(PARAM_DESCRIPTIONS.cursor),
});

const TOOL_DESCRIPTION = `Get a thread conversation with all its replies.

Returns the parent message and all replies in a thread. This is equivalent to clicking on "X replies" in Slack to expand a thread.

**Returns:**
- Parent message with full content
- All reply messages in chronological order
- Reactions on each message
- Files attached to the parent or to any reply, with their ids for slack_download_file
- Timestamps for each message

Thread replies — and files attached to them — do not appear in slack_get_channel's message list, so this is the tool that reads them.

**Use cases:**
- Read an entire threaded conversation
- Get context before replying to a thread
- Review discussion history on a topic
- Find the latest reply timestamp for adding new replies

**Note:** The thread_ts parameter is the timestamp of the parent message, not a reply.`;

export function getThreadTool(server: Server, clientFactory: ClientFactory) {
  return {
    name: 'slack_get_thread',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object' as const,
      properties: {
        channel_id: {
          type: 'string',
          description: PARAM_DESCRIPTIONS.channel_id,
        },
        thread_ts: {
          type: 'string',
          description: PARAM_DESCRIPTIONS.thread_ts,
        },
        reply_limit: {
          type: 'number',
          default: 50,
          minimum: 1,
          maximum: 200,
          description: PARAM_DESCRIPTIONS.reply_limit,
        },
        cursor: {
          type: 'string',
          description: PARAM_DESCRIPTIONS.cursor,
        },
      },
      required: ['channel_id', 'thread_ts'],
    },
    handler: async (args: unknown) => {
      try {
        const parsed = GetThreadSchema.parse(args);
        const client = clientFactory();

        const { messages, hasMore, nextCursor } = await client.getThread(
          parsed.channel_id,
          parsed.thread_ts,
          { limit: parsed.reply_limit, cursor: parsed.cursor }
        );

        if (messages.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: 'Thread not found or has no messages.',
              },
            ],
          };
        }

        // The parent heads the first page. A cursor page may not carry it again.
        const parent = messages[0].ts === parsed.thread_ts ? messages[0] : undefined;
        const replies = parent ? messages.slice(1) : messages;

        let output = `# Thread in channel ${parsed.channel_id}\n\n`;

        if (parent) {
          const parentTime = new Date(parseFloat(parent.ts) * 1000).toISOString();
          const parentSender = parent.user || parent.bot_id || 'unknown';
          const parentReactions = parent.reactions
            ? `\nReactions: ${parent.reactions.map((r) => `:${r.name}: ${r.count}`).join(' ')}`
            : '';

          output += `## Parent Message\n`;
          output += `**${parentSender}** (${parentTime})\n`;
          output += `${parent.text}${parentReactions}\n`;
          output += formatMessageExtras(parent);
          output += `ts: ${parent.ts}\n\n`;
        }

        // Format replies
        if (replies.length > 0) {
          output += `## Replies (${replies.length}${hasMore ? '+' : ''}):\n\n`;

          for (const reply of replies) {
            const time = new Date(parseFloat(reply.ts) * 1000).toISOString();
            const sender = reply.user || reply.bot_id || 'unknown';
            const reactions = reply.reactions
              ? `\nReactions: ${reply.reactions.map((r) => `:${r.name}: ${r.count}`).join(' ')}`
              : '';

            output += `**${sender}** (${time})\n`;
            output += `${reply.text}${reactions}\n`;
            output += formatMessageExtras(reply);
            output += `ts: ${reply.ts}\n\n`;
          }

          if (hasMore && nextCursor) {
            output += `_More replies available. next_cursor: ${nextCursor} — pass it as cursor to read the next page._\n`;
          } else if (hasMore) {
            output += `_More replies available. Increase reply_limit to see more._\n`;
          }
        } else {
          output += '_No replies yet._\n';
        }

        return {
          content: [
            {
              type: 'text',
              text: output,
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error fetching thread: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    },
  };
}
