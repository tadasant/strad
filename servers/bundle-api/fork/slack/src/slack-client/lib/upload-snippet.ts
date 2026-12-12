import type { SlackFile } from '../../types.js';
import { uploadFile } from './upload-file.js';

/**
 * Uploads text content as a snippet/file to Slack. The text is UTF-8 encoded
 * and goes through the same external-upload flow as any file (`upload-file.ts`).
 */
export async function uploadSnippet(
  baseUrl: string,
  headers: Record<string, string>,
  content: string,
  options: {
    channelId: string;
    filename?: string;
    title?: string;
    threadTs?: string;
  }
): Promise<SlackFile> {
  return uploadFile(baseUrl, headers, Buffer.from(content, 'utf-8'), {
    channelId: options.channelId,
    filename: options.filename ?? 'snippet.txt',
    title: options.title,
    threadTs: options.threadTs,
  });
}
