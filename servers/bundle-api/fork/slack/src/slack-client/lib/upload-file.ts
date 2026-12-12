import type { SlackFile } from '../../types.js';
import { slackApiError } from './slack-error.js';

interface GetUploadURLResponse {
  ok: boolean;
  upload_url?: string;
  file_id?: string;
  error?: string;
  needed?: string;
}

interface CompleteUploadResponse {
  ok: boolean;
  files?: SlackFile[];
  error?: string;
  needed?: string;
}

export interface UploadFileOptions {
  channelId: string;
  filename: string;
  title?: string;
  threadTs?: string;
  /** A message posted with the file, as its comment. mrkdwn. */
  initialComment?: string;
  /** Alt text for an image, read by screen readers. */
  altText?: string;
}

/**
 * Uploads bytes as a file to a Slack conversation through the external-upload
 * flow: `files.getUploadURLExternal`, a POST of the raw bytes to the URL it
 * returns, then `files.completeUploadExternal` to share it.
 *
 * The deprecated `files.upload` stopped working for new apps in May 2024 and
 * was fully retired in November 2025. Both Slack calls need `files:write`.
 */
export async function uploadFile(
  baseUrl: string,
  headers: Record<string, string>,
  bytes: Buffer,
  options: UploadFileOptions
): Promise<SlackFile> {
  // Step 1: Get an upload URL from Slack
  const params = new URLSearchParams({
    filename: options.filename,
    length: bytes.length.toString(),
  });
  if (options.altText) params.set('alt_txt', options.altText);

  const uploadUrlResponse = await fetch(`${baseUrl}/files.getUploadURLExternal?${params}`, {
    method: 'GET',
    headers,
  });

  if (!uploadUrlResponse.ok) {
    throw new Error(
      `Failed to get upload URL: ${uploadUrlResponse.status} ${uploadUrlResponse.statusText}`
    );
  }

  const uploadUrlData = (await uploadUrlResponse.json()) as GetUploadURLResponse;

  if (!uploadUrlData.ok) {
    throw slackApiError('files.getUploadURLExternal', uploadUrlData);
  }

  if (!uploadUrlData.upload_url || !uploadUrlData.file_id) {
    throw new Error('Missing upload_url or file_id in response');
  }

  // Step 2: Upload the bytes to the presigned URL (no auth headers needed)
  const uploadResponse = await fetch(uploadUrlData.upload_url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
    },
    // A view over the same memory, not a copy. The cast is only TypeScript's:
    // fetch's BodyInit is typed over ArrayBuffer and a Buffer over ArrayBufferLike.
    body: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) as Uint8Array<ArrayBuffer>,
  });

  if (!uploadResponse.ok) {
    throw new Error(
      `Failed to upload file content: ${uploadResponse.status} ${uploadResponse.statusText}`
    );
  }

  // Step 3: Complete the upload and share it in the conversation
  const completeBody: {
    files: Array<{ id: string; title?: string }>;
    channel_id: string;
    thread_ts?: string;
    initial_comment?: string;
  } = {
    files: [
      {
        id: uploadUrlData.file_id,
        title: options.title,
      },
    ],
    channel_id: options.channelId,
  };

  if (options.threadTs) {
    completeBody.thread_ts = options.threadTs;
  }
  if (options.initialComment) {
    completeBody.initial_comment = options.initialComment;
  }

  const completeResponse = await fetch(`${baseUrl}/files.completeUploadExternal`, {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(completeBody),
  });

  if (!completeResponse.ok) {
    throw new Error(
      `Failed to complete upload: ${completeResponse.status} ${completeResponse.statusText}`
    );
  }

  const completeData = (await completeResponse.json()) as CompleteUploadResponse;

  if (!completeData.ok) {
    throw slackApiError('files.completeUploadExternal', completeData);
  }

  const file = completeData.files?.[0];
  if (!file) {
    // Return a minimal file object using the file_id we already know
    return {
      id: uploadUrlData.file_id,
      name: options.filename,
      title: options.title,
    };
  }

  return file;
}
