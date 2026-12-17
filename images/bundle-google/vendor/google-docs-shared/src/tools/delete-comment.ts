import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';
import type { ClientFactory } from '../server.js';
import { parseDocumentId } from '../utils/parse-document-id.js';
import { explainPostError, quoteText, readOwnPost, writeOwnPost } from '../utils/own-post.js';
import { logError } from '../logging.js';

const PARAM_DESCRIPTIONS = {
  document_id: 'The Google Docs document ID, or the full document URL. Both forms are accepted.',
  comment_id:
    'The ID of the comment thread — the "Comment ID" that list_comments prints. ' +
    'Without reply_id, the whole thread is deleted. Example: "AAABcD3fGh4"',
  reply_id:
    'Optional. The "Reply ID" that list_comments prints, to delete only that reply and keep ' +
    'the rest of the thread. Example: "AAABcD3fGh8"',
} as const;

// Strict, and a blank `reply_id` is refused: a misspelled or empty one read as
// "no reply_id" would delete the whole thread for a caller who meant one reply.
export const DeleteCommentSchema = z.strictObject({
  document_id: z.string().min(1).describe(PARAM_DESCRIPTIONS.document_id),
  comment_id: z.string().trim().min(1).describe(PARAM_DESCRIPTIONS.comment_id),
  reply_id: z.string().trim().min(1).optional().describe(PARAM_DESCRIPTIONS.reply_id),
});

const TOOL_DESCRIPTION = `Permanently delete a comment thread on a Google Doc, or one reply in it.

**Without \`reply_id\` this deletes the whole thread**, including replies other
people wrote. With \`reply_id\` it deletes that reply alone. Neither can be
undone, so the result includes the deleted text. To close a thread and keep
its history, use \`reply_to_comment\` with \`resolve: true\` instead.

**Only works on comments this server's own account wrote.** Google lets only
the author of a comment or reply delete it, whatever access anyone else has to
the document. \`list_comments\` marks the account's own with "(you)". Anyone
else's is refused, naming its author, and nothing changes.

**Parameters:**
- document_id: Document ID or full Docs URL (required)
- comment_id: The thread's comment ID (required)
- reply_id: Delete only this reply in the thread (optional)

**Returns:** what was deleted, with its text. The document's own text is not
touched.

**Examples:**
- Remove a comment posted by mistake: \`{ comment_id }\`
- Remove one reply: \`{ comment_id, reply_id }\`

Google may refuse to delete a reply that resolved, reopened or assigned the
thread.`;

export function deleteCommentTool(_server: Server, clientFactory: ClientFactory) {
  return {
    name: 'delete_comment',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object' as const,
      properties: {
        document_id: { type: 'string', description: PARAM_DESCRIPTIONS.document_id },
        comment_id: { type: 'string', description: PARAM_DESCRIPTIONS.comment_id },
        reply_id: { type: 'string', description: PARAM_DESCRIPTIONS.reply_id },
      },
      required: ['document_id', 'comment_id'],
      additionalProperties: false,
    },
    handler: async (args: unknown) => {
      try {
        const { comment_id, reply_id, ...parsed } = DeleteCommentSchema.parse(args ?? {});
        const documentId = parseDocumentId(parsed.document_id);
        const client = clientFactory();

        const { post, thread } = await readOwnPost(client, documentId, comment_id, reply_id);
        let deleted = `- **Deleted text:**\n${quoteText(post.content)}\n`;
        let summary = `Reply ${reply_id} in comment ${comment_id} on ${documentId} deleted. The thread is still there.`;
        if (reply_id === undefined) {
          const replies = (thread.replies ?? []).filter((r) => !r.deleted);
          summary = `Comment ${comment_id} on ${documentId} deleted.`;
          if (replies.length > 0) summary += ` Its thread had ${replies.length} repl${replies.length === 1 ? 'y' : 'ies'}.`;
          for (const reply of replies) {
            deleted += `- **Reply from ${reply.author?.displayName ?? 'Unknown'}:**\n${quoteText(reply.content)}\n`;
          }
        }

        await writeOwnPost(
          () => client.deleteComment(documentId, comment_id, { replyId: reply_id }),
          deleted.trimEnd()
        );
        const output = `${summary}\n\n${deleted}`;

        return { content: [{ type: 'text', text: output.trimEnd() }] };
      } catch (error) {
        logError('delete-comment-tool', error);
        return {
          content: [{ type: 'text', text: `Error deleting comment: ${explainPostError(error)}` }],
          isError: true,
        };
      }
    },
  };
}
