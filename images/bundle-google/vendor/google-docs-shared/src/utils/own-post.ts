import type { IGoogleDocsClient } from '../server.js';
import { GoogleApiError } from '../google-docs-client/lib/api-errors.js';
import type { DriveComment, DriveCommentReply } from '../types.js';

/** What `edit_comment` and `delete_comment` say about whose comments they can touch. */
export const OWN_ONLY =
  'Google lets only the author of a comment or reply edit or delete it, whatever access ' +
  'anyone else has to the document.';

export interface OwnPost {
  /** The comment, or the reply when one was named. */
  post: DriveComment | DriveCommentReply;
  /** The thread it is in. The same object as `post` for a comment. */
  thread: DriveComment;
}

/**
 * Read the comment or reply about to be changed, and refuse it if somebody else
 * wrote it. Google's guide says to check `author.me` first; its own refusal
 * does not say who the author is or what to do instead. An answer that leaves
 * `author.me` out settles nothing, so that case goes to Google.
 *
 * The read is also the one copy of the old text: an edit and a delete are both
 * final, so the caller hands it back in the result.
 */
export async function readOwnPost(
  client: IGoogleDocsClient,
  documentId: string,
  commentId: string,
  replyId?: string
): Promise<OwnPost> {
  const thread = await client.getComment(documentId, commentId);
  const post =
    replyId === undefined ? thread : (thread.replies ?? []).find((r) => r.id === replyId);
  if (!post || post.deleted) {
    throw new Error(
      `${replyId === undefined ? `Comment ${commentId}` : `Reply ${replyId} in comment ${commentId}`} ` +
        'does not exist, or is already deleted. Nothing was changed. list_comments has the current IDs.'
    );
  }
  if (post.author?.me === false) {
    const author = post.author.displayName ?? 'someone else';
    throw new Error(
      `This ${replyId === undefined ? 'comment' : 'reply'} was written by ${author}, not by the ` +
        `account this server signs in as. ${OWN_ONLY} Nothing was changed. ` +
        'reply_to_comment can answer the thread, or resolve it with resolve=true.'
    );
  }
  return { post, thread };
}

/** Google's error, with the likely cause added where its own text does not give it. */
export function explainPostError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!(error instanceof GoogleApiError)) return message;
  if (error.status === 403) {
    return `${message}. If somebody else wrote this comment, that is why: ${OWN_ONLY}`;
  }
  if (error.status === 404) {
    return `${message}. The document or the comment was not found, or the comment is already deleted. Take the ID from list_comments.`;
  }
  return message;
}

/** A post's text as an indented block, or a note that it had none. */
export function quoteText(content?: string): string {
  return content?.trim() ? `  > ${content.trim().replace(/\n/g, '\n  > ')}` : '  _(no text)_';
}
