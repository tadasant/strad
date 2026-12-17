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
    'Example: "AAABcD3fGh4"',
  content:
    'The new text. It replaces the old text entirely. Example: "Should this say Q3, not Q2?"',
  reply_id:
    'Optional. The "Reply ID" that list_comments prints, to edit that reply instead of the ' +
    'comment that opened the thread. Example: "AAABcD3fGh8"',
} as const;

// Strict: an unknown key is refused, because a misspelled `reply_id` dropped in
// silence would overwrite the comment for a caller who meant one reply.
export const EditCommentSchema = z.strictObject({
  document_id: z.string().min(1).describe(PARAM_DESCRIPTIONS.document_id),
  comment_id: z.string().trim().min(1).describe(PARAM_DESCRIPTIONS.comment_id),
  content: z
    .string()
    .refine((s) => s.trim().length > 0, 'content must not be blank')
    .describe(PARAM_DESCRIPTIONS.content),
  reply_id: z.string().trim().min(1).optional().describe(PARAM_DESCRIPTIONS.reply_id),
});

const TOOL_DESCRIPTION = `Change the text of a comment on a Google Doc, or of one reply in its thread.

**Only works on comments this server's own account wrote.** Google lets only
the author of a comment or reply edit it, whatever access anyone else has to
the document. \`list_comments\` marks the account's own with "(you)". Anyone
else's is refused, naming its author, and nothing changes; use
\`reply_to_comment\` to answer it instead.

The new text replaces the old, and Google keeps no earlier version this server
can restore, so the result includes the old text. The passage the comment is
attached to, the replies and the resolved state are not part of the request.
To attach a comment to a different passage, add a new one; deleting the old one
takes its replies with it.

**Parameters:**
- document_id: Document ID or full Docs URL (required)
- comment_id: The thread's comment ID (required)
- content: The new text, in full (required)
- reply_id: Edit this reply in the thread instead of the comment (optional)

**Returns:** what was edited, the old text and the new text.

**Examples:**
- Fix a typo in a comment: \`{ comment_id, content: "Should this say Q3?" }\`
- Correct a reply: \`{ comment_id, reply_id, content: "Yes, Q3 and Q4." }\`

Google may notify the thread's participants, per their own Docs notification
settings.`;

export function editCommentTool(_server: Server, clientFactory: ClientFactory) {
  return {
    name: 'edit_comment',
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object' as const,
      properties: {
        document_id: { type: 'string', description: PARAM_DESCRIPTIONS.document_id },
        comment_id: { type: 'string', description: PARAM_DESCRIPTIONS.comment_id },
        content: { type: 'string', description: PARAM_DESCRIPTIONS.content },
        reply_id: { type: 'string', description: PARAM_DESCRIPTIONS.reply_id },
      },
      required: ['document_id', 'comment_id', 'content'],
      additionalProperties: false,
    },
    handler: async (args: unknown) => {
      try {
        const { comment_id, reply_id, content, ...parsed } = EditCommentSchema.parse(args ?? {});
        const documentId = parseDocumentId(parsed.document_id);
        const client = clientFactory();

        const { post } = await readOwnPost(client, documentId, comment_id, reply_id);
        const updated = await writeOwnPost(
          () => client.updateComment(documentId, comment_id, { content, replyId: reply_id }),
          quoteText(post.content)
        );

        let output =
          reply_id === undefined
            ? `Comment ${comment_id} on ${documentId} edited.\n\n`
            : `Reply ${reply_id} in comment ${comment_id} on ${documentId} edited.\n\n`;
        if (updated.modifiedTime) output += `- **Modified:** ${updated.modifiedTime}\n`;
        output += `- **Old text:**\n${quoteText(post.content)}\n`;
        // Google's copy of the text, not the request's, so a change it did not make shows.
        output += `- **New text:**\n${quoteText(updated.content)}\n`;

        return { content: [{ type: 'text', text: output.trimEnd() }] };
      } catch (error) {
        logError('edit-comment-tool', error);
        return {
          content: [{ type: 'text', text: `Error editing comment: ${explainPostError(error)}` }],
          isError: true,
        };
      }
    },
  };
}
