import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';
import type { ClientFactory } from '../server.js';
import { formatMessageExtras } from './format-message-extras.js';
import { TIME_BOUND_FORMS, parseTimeBound, threadPointer } from './time-bounds.js';

const PARAM_DESCRIPTIONS = {
  channel_id:
    'The unique identifier of the channel (e.g., "C1234567890"). ' +
    'Get channel IDs using the slack_get_channels tool.',
  include_messages:
    'Whether to include recent messages from the channel. Default: true. ' +
    'Set to false to only get channel metadata.',
  message_limit:
    'Maximum number of messages to return per page when include_messages is true. ' +
    'Default: 20. Maximum: 100. To read further back, pass the next_cursor this tool prints as cursor.',
  cursor:
    'Continue reading OLDER messages: pass the next_cursor value from a previous call with the ' +
    'same channel_id, oldest and latest. Omit for the newest page.',
  oldest:
    'Only messages posted at or after this time. ' + TIME_BOUND_FORMS,
  latest:
    'Only messages posted at or before this time — use it to jump to a period without paging ' +
    'through everything newer. ' +
    TIME_BOUND_FORMS,
} as const;

export const GetChannelSchema = z.object({
  channel_id: z.string().min(1).describe(PARAM_DESCRIPTIONS.channel_id),
  include_messages: z.boolean().default(true).describe(PARAM_DESCRIPTIONS.include_messages),
  message_limit: z.number().min(1).max(100).default(20).describe(PARAM_DESCRIPTIONS.message_limit),
  cursor: z.string().min(1).optional().describe(PARAM_DESCRIPTIONS.cursor),
  oldest: z.string().min(1).optional().describe(PARAM_DESCRIPTIONS.oldest),
  latest: z.string().min(1).optional().describe(PARAM_DESCRIPTIONS.latest),
});

const TOOL_DESCRIPTION = `Get detailed information about a Slack channel, optionally including its messages — the newest page, or any older page.

Returns channel metadata (name, topic, purpose, member count) and a page of messages. This is equivalent to opening a channel in Slack and scrolling.

**What a page contains — read this before concluding something was never posted:**
- TOP-LEVEL messages only (plus thread replies someone chose to "also send to channel").
- Thread replies are NOT included, and neither are files attached to them. Each thread parent carries a "🧵 Thread: N replies" line; open it with slack_get_thread.
- To find files wherever they were posted, including inside threads, use slack_list_files.
- To look for a word or phrase across history AND thread replies, use slack_scan_channel.

**Reading further back:** each page ends with a next_cursor when older messages exist. Pass it as cursor (same channel_id, oldest and latest) for the next older page. Use oldest/latest to read one period directly.

**Returns:**
- Channel details: name, topic, purpose, member count, creation date
- Messages (if include_messages is true), newest first: sender, content, timestamp, reactions, attached file names and ids, and the thread pointer

**Use cases:**
- Get context about a channel before posting
- Read recent messages to understand current discussions
- Page back through history, or read what was said during a given week
- Find threads that may need responses`;

export function getChannelTool(server: Server, clientFactory: ClientFactory) {
  return {
    name: 'slack_get_channel',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object' as const,
      properties: {
        channel_id: {
          type: 'string',
          description: PARAM_DESCRIPTIONS.channel_id,
        },
        include_messages: {
          type: 'boolean',
          default: true,
          description: PARAM_DESCRIPTIONS.include_messages,
        },
        message_limit: {
          type: 'number',
          default: 20,
          minimum: 1,
          maximum: 100,
          description: PARAM_DESCRIPTIONS.message_limit,
        },
        cursor: {
          type: 'string',
          description: PARAM_DESCRIPTIONS.cursor,
        },
        oldest: {
          type: 'string',
          description: PARAM_DESCRIPTIONS.oldest,
        },
        latest: {
          type: 'string',
          description: PARAM_DESCRIPTIONS.latest,
        },
      },
      required: ['channel_id'],
    },
    handler: async (args: unknown) => {
      try {
        const parsed = GetChannelSchema.parse(args);
        const client = clientFactory();

        // Get channel info
        const channel = await client.getChannel(parsed.channel_id);

        // Build channel info section
        const flags = [];
        if (channel.is_private) flags.push('private');
        if (channel.is_archived) flags.push('archived');
        if (channel.is_general) flags.push('general');

        let output = `# Channel: #${channel.name}\n`;
        if (flags.length > 0) {
          output += `Status: ${flags.join(', ')}\n`;
        }
        output += `ID: ${channel.id}\n`;
        if (channel.topic?.value) {
          output += `Topic: ${channel.topic.value}\n`;
        }
        if (channel.purpose?.value) {
          output += `Purpose: ${channel.purpose.value}\n`;
        }
        if (channel.num_members !== undefined) {
          output += `Members: ${channel.num_members}\n`;
        }
        output += `Created: ${new Date(channel.created * 1000).toISOString()}\n`;

        // Get messages if requested
        if (parsed.include_messages) {
          const oldest = parsed.oldest ? parseTimeBound(parsed.oldest, 'oldest') : undefined;
          const latest = parsed.latest ? parseTimeBound(parsed.latest, 'latest') : undefined;
          const { messages, hasMore, nextCursor } = await client.getMessages(parsed.channel_id, {
            limit: parsed.message_limit,
            cursor: parsed.cursor,
            oldest,
            latest,
            // "at or after" / "at or before": the message AT a named ts is in range.
            inclusive: oldest || latest ? true : undefined,
          });

          const paged = Boolean(parsed.cursor || oldest || latest);
          if (messages.length > 0) {
            const heading = paged ? 'Messages' : 'Recent Messages';
            output += `\n## ${heading} (${messages.length}${hasMore ? '+' : ''}), newest first:\n\n`;

            for (const msg of messages) {
              const time = new Date(parseFloat(msg.ts) * 1000).toISOString();
              const sender = msg.user || msg.bot_id || 'unknown';
              const threadInfo = msg.reply_count ? ` [${msg.reply_count} replies]` : '';
              const reactions = msg.reactions
                ? ` | Reactions: ${msg.reactions.map((r) => `:${r.name}: ${r.count}`).join(' ')}`
                : '';

              output += `**${sender}** (${time})${threadInfo}${reactions}\n`;
              output += `${msg.text}\n`;
              output += formatMessageExtras(msg);
              output += threadPointer(msg);
              if (msg.thread_ts && msg.thread_ts !== msg.ts) {
                output += `↳ Reply to thread: ${msg.thread_ts}\n`;
              }
              output += `ts: ${msg.ts}\n\n`;
            }

            const oldestShown = messages[messages.length - 1].ts;
            if (hasMore && nextCursor) {
              output +=
                `_Older messages exist (this page reaches back to ts ${oldestShown}). ` +
                `next_cursor: ${nextCursor} — pass it as cursor to read the next older page._\n`;
            } else if (hasMore) {
              output += `_Older messages exist: pass latest: "${oldestShown}" to read back from here (that message repeats)._\n`;
            } else {
              output += oldest
                ? '_No older messages in this range: this is the start of the requested range._\n'
                : '_No older messages: this is the start of the history._\n';
            }
            output +=
              '_Thread replies, and files attached to them, are not in this list — see the 🧵 lines, slack_list_files and slack_scan_channel._\n';
          } else {
            output += paged
              ? '\n_No top-level messages in this range. Thread replies are not listed here — try slack_list_files or slack_scan_channel._\n'
              : '\n_No messages in this channel yet._\n';
          }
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
              text: `Error fetching channel: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
          isError: true,
        };
      }
    },
  };
}
