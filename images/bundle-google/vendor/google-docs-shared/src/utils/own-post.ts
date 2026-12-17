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

/** An error's text, with where the IDs come from when Google could not find one. */
export function explainPostError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof GoogleApiError && error.status === 404) {
    return `${message}. The document or the comment was not found, or the comment is already deleted. Take the ID from list_comments.`;
  }
  return message;
}

/**
 * Run the edit or the delete itself, and make its failure say what the caller
 * needs: the author rule when Google refused (Drive documents no status for
 * it; the Docs API's is a 400), and the old text when the outcome is unknown,
 * because a write that lands and then loses its answer has destroyed the only
 * other copy.
 */
export async function writeOwnPost<T>(write: () => Promise<T>, oldText: string): Promise<T> {
  try {
    return await write();
  } catch (error) {
    const status = error instanceof GoogleApiError ? error.status : undefined;
    if (status === 400 || status === 403) {
      throw new Error(
        `${explainPostError(error)}. If somebody else wrote this, that is why: ${OWN_ONLY}`
      );
    }
    if (status === undefined || status >= 500) {
      throw new Error(
        `${explainPostError(error)}. Whether the change was made is unknown: check with ` +
          `list_comments before retrying. The text before the call:\n\n${oldText}`
      );
    }
    throw error;
  }
}

/** A post's text as an indented block, or a note that it had none. */
export function quoteText(content?: string): string {
  return content?.trim() ? `  > ${content.trim().replace(/\n/g, '\n  > ')}` : '  _(no text)_';
}
