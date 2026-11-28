import type { FileList, SlackFile } from '../../types.js';
import { slackApiError } from './slack-error.js';

interface FilesListResponse {
  ok: boolean;
  files?: SlackFile[];
  paging?: { count?: number; total?: number; page?: number; pages?: number };
  error?: string;
  needed?: string;
}

export interface ListFilesOptions {
  /** Only files shared into this conversation. */
  channel?: string;
  /** Only files uploaded by this user. */
  user?: string;
  /** Unix seconds, inclusive lower bound on upload time. */
  tsFrom?: string;
  /** Unix seconds, inclusive upper bound on upload time. */
  tsTo?: string;
  /** Comma-separated Slack file types: `all`, `spaces`, `snippets`, `images`, `gdocs`, `zips`, `pdfs`. */
  types?: string;
  count?: number;
  page?: number;
}

/**
 * One page of `files.list` (scope `files:read`), newest first.
 *
 * This is the one Slack read that sees a file regardless of WHERE in a
 * conversation it was posted: `conversations.history` returns only top-level
 * messages, so a file attached to a thread reply is invisible to it.
 */
export async function listFiles(
  baseUrl: string,
  headers: Record<string, string>,
  options: ListFilesOptions = {}
): Promise<FileList> {
  const params = new URLSearchParams({
    count: String(options.count ?? 50),
    page: String(options.page ?? 1),
  });
  if (options.channel) params.set('channel', options.channel);
  if (options.user) params.set('user', options.user);
  if (options.tsFrom) params.set('ts_from', options.tsFrom);
  if (options.tsTo) params.set('ts_to', options.tsTo);
  if (options.types) params.set('types', options.types);

  const response = await fetch(`${baseUrl}/files.list?${params}`, { method: 'GET', headers });
  if (!response.ok) {
    throw new Error(`Failed to list files: ${response.status} ${response.statusText}`);
  }

  const data = (await response.json()) as FilesListResponse;
  if (!data.ok) {
    throw slackApiError('files.list', data);
  }

  const files = data.files ?? [];
  return {
    files,
    page: data.paging?.page ?? options.page ?? 1,
    pages: data.paging?.pages ?? 1,
    total: data.paging?.total ?? files.length,
  };
}
