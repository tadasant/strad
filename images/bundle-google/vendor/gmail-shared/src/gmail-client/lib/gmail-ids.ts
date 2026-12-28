/**
 * The shapes of the Gmail IDs this client puts in a request path, and the one
 * check every such call makes before it builds a URL.
 *
 * `fetch` resolves `..` in a path and reads `?` and `#` as the end of it, so an
 * ID spliced in as given can turn a request against one resource into a request
 * against another: `drafts/../messages/<id>` is a MESSAGE. An ID outside its
 * set is refused here instead, with an error that says where a valid one comes
 * from.
 *
 * Gmail documents its IDs as opaque strings, so these hold the alphabet and not
 * a format. A value of the right alphabet that names nothing is Gmail's to
 * refuse.
 */

/** `r-1234567890123456789`, `r123…` */
export const DRAFT_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

/** `19a0000000000001`: 16 hex digits in practice. */
export const MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

/**
 * `ANGjdJ8…`: a base64url token, hundreds of characters long. Gmail documents
 * no maximum, so there is none here: a limit that is too short would refuse a
 * valid download. Trailing `=` padding is allowed, and is inert in a path.
 */
export const ATTACHMENT_ID_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;

const CHARACTERS = 'only letters, digits, "-" and "_"';

function assertId(
  kind: string,
  pattern: RegExp,
  value: string,
  rule: string,
  source: string
): void {
  if (pattern.test(value)) return;
  throw new Error(
    `Not a Gmail ${kind} ID: ${JSON.stringify(value.slice(0, 64))}. ` +
      `${rule}. ${source}`
  );
}

/**
 * Refuses a value that is not shaped like a message ID. `parameter` is the name
 * the caller knows it by. A tool calls this before its first request; the
 * client calls it again, through {@link messagePath}, when it builds the URL.
 */
export function assertMessageId(messageId: string, parameter = 'email_id'): void {
  assertId(
    'message',
    MESSAGE_ID_PATTERN,
    messageId,
    `${parameter} takes ${CHARACTERS}, at most 256 of them`,
    'Get one from list_email_conversations or search_email_conversations.'
  );
}

/** The same for a draft ID, in a path or, for a send, in the body. */
export function assertDraftId(draftId: string, parameter = 'draft_id'): void {
  assertId(
    'draft',
    DRAFT_ID_PATTERN,
    draftId,
    `${parameter} takes ${CHARACTERS}, at most 256 of them`,
    'Get one from list_draft_emails or upsert_draft_email.'
  );
}

export function draftPath(draftId: string): string {
  assertDraftId(draftId);
  return `/drafts/${draftId}`;
}

export function messagePath(messageId: string): string {
  assertMessageId(messageId);
  return `/messages/${messageId}`;
}

export function attachmentPath(messageId: string, attachmentId: string): string {
  const message = messagePath(messageId);
  assertId(
    'attachment',
    ATTACHMENT_ID_PATTERN,
    attachmentId,
    `attachmentId takes ${CHARACTERS}`,
    "It is the body.attachmentId of a part in the message's payload."
  );
  return `${message}/attachments/${attachmentId}`;
}
