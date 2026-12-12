// `slack_upload_file` — bytes into a conversation, inline.
//
// Pinned here: the tool takes exactly one of source_url and content_base64;
// the bytes Slack receives are the bytes the caller gave; the thread, caption
// and alt text reach Slack's two calls; a caption is linted as mrkdwn; and the
// URL fetch refuses what it must (non-https, private addresses, too many
// redirects, too many bytes).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createRegisterTools } from '../src/tools.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { uploadFileTool, decodeBase64, defaultFilename } from '../src/tools/upload-file.js';
import { fetchSource, type FetchedSource } from '../src/fetch-source.js';
import { uploadFile } from '../src/slack-client/lib/upload-file.js';
import type { ISlackClient } from '../src/server.js';
import type { UploadFileOptions } from '../src/slack-client/lib/upload-file.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function recordingClient() {
  const calls: Array<{ bytes: Buffer; options: UploadFileOptions }> = [];
  const client = {
    async uploadFile(bytes: Buffer, options: UploadFileOptions) {
      calls.push({ bytes, options });
      return {
        id: 'F0ABC123DEF',
        name: options.filename,
        permalink: `https://example.slack.com/files/U1/F0ABC123DEF/${options.filename}`,
      };
    },
  } as unknown as ISlackClient;
  return { client, calls };
}

function textOf(result: { content: Array<{ text: string }> }): string {
  return result.content.map((c) => c.text).join('\n');
}

async function listed(groups: Array<'readonly' | 'write'>): Promise<string[]> {
  let handler: (() => Promise<{ tools: Array<{ name: string }> }>) | null = null;
  const fake = {
    setRequestHandler(schema: unknown, h: () => Promise<{ tools: Array<{ name: string }> }>) {
      if (schema === ListToolsRequestSchema) handler = h;
    },
  };
  createRegisterTools(() => ({}) as ISlackClient, groups)(fake as never);
  const { tools } = await handler!();
  return tools.map((t) => t.name);
}

describe('slack_upload_file registration', () => {
  it('is a write tool, and only a write tool', async () => {
    expect(await listed(['write'])).toContain('slack_upload_file');
    expect(await listed(['readonly'])).not.toContain('slack_upload_file');
  });
});

describe('slack_upload_file handler', () => {
  it('uploads base64 bytes verbatim, into the thread, with caption and alt text', async () => {
    const { client, calls } = recordingClient();
    const tool = uploadFileTool(null as never, () => client);
    const result = await tool.handler({
      channel_id: 'D0BGVRZRX4Z',
      thread_ts: '1797088549.649749',
      content_base64: PNG.toString('base64'),
      initial_comment: '*Daily check-in*',
      alt_text: 'Weight trend',
    });
    expect(result.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.bytes.equals(PNG)).toBe(true);
    expect(calls[0]!.options).toEqual({
      channelId: 'D0BGVRZRX4Z',
      filename: 'image.png',
      title: undefined,
      threadTs: '1797088549.649749',
      initialComment: '*Daily check-in*',
      altText: 'Weight trend',
    });
    const text = textOf(result);
    expect(text).toContain('File ID: F0ABC123DEF');
    expect(text).toContain('Thread: 1797088549.649749');
    expect(text).toContain(`Size: ${PNG.length} bytes`);
    expect(text).not.toContain('mrkdwn warning');
  });

  it('fetches source_url and names the file from the URL', async () => {
    const { client, calls } = recordingClient();
    const fetched: string[] = [];
    const tool = uploadFileTool(null as never, () => client, {
      fetchSource: async (url): Promise<FetchedSource> => {
        fetched.push(url);
        return { bytes: PNG, contentType: 'image/png', filename: 'progress.png' };
      },
    });
    const result = await tool.handler({
      channel_id: 'C1',
      source_url: 'https://storage.example.com/a/progress.png?X-Goog-Signature=abc',
    });
    expect(result.isError).toBeUndefined();
    expect(fetched).toEqual(['https://storage.example.com/a/progress.png?X-Goog-Signature=abc']);
    expect(calls[0]!.options.filename).toBe('progress.png');
    expect(calls[0]!.bytes.equals(PNG)).toBe(true);
  });

  it('an explicit filename wins', async () => {
    const { client, calls } = recordingClient();
    const tool = uploadFileTool(null as never, () => client);
    await tool.handler({ channel_id: 'C1', content_base64: PNG.toString('base64'), filename: 'x.png' });
    expect(calls[0]!.options.filename).toBe('x.png');
  });

  it('refuses both sources, and neither, before calling Slack', async () => {
    const { client, calls } = recordingClient();
    const tool = uploadFileTool(null as never, () => client);
    for (const args of [
      { channel_id: 'C1' },
      { channel_id: 'C1', content_base64: 'aGk=', source_url: 'https://example.com/a.png' },
    ]) {
      const result = await tool.handler(args);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('exactly one of source_url and content_base64');
    }
    expect(calls).toHaveLength(0);
  });

  it('reports a fetch failure as an error and uploads nothing', async () => {
    const { client, calls } = recordingClient();
    const tool = uploadFileTool(null as never, () => client, {
      fetchSource: async () => {
        throw new Error('source_url answered HTTP 403');
      },
    });
    const result = await tool.handler({ channel_id: 'C1', source_url: 'https://example.com/a.png' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('HTTP 403');
    expect(calls).toHaveLength(0);
  });

  it('reads the permalink from files.info when the upload answer lacks it', async () => {
    const client = {
      async uploadFile() {
        return { id: 'F9', title: 'x' };
      },
      async getFileInfo(id: string) {
        return { id, name: 'progress.png', permalink: 'https://example.slack.com/files/U1/F9/p.png' };
      },
    } as unknown as ISlackClient;
    const tool = uploadFileTool(null as never, () => client);
    const text = textOf(await tool.handler({ channel_id: 'C1', content_base64: PNG.toString('base64') }));
    expect(text).toContain('Permalink: https://example.slack.com/files/U1/F9/p.png');
  });

  it('a failed files.info still reports the upload as a success', async () => {
    const client = {
      async uploadFile() {
        return { id: 'F9' };
      },
      async getFileInfo() {
        throw new Error('missing_scope');
      },
    } as unknown as ISlackClient;
    const tool = uploadFileTool(null as never, () => client);
    const result = await tool.handler({ channel_id: 'C1', content_base64: PNG.toString('base64') });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('File ID: F9');
  });

  it('lints the caption as mrkdwn, after the upload, without rewriting it', async () => {
    const { client, calls } = recordingClient();
    const tool = uploadFileTool(null as never, () => client);
    const caption = 'Weight ~80 kg, protein ~150 g';
    const result = await tool.handler({
      channel_id: 'C1',
      content_base64: PNG.toString('base64'),
      initial_comment: caption,
    });
    expect(calls[0]!.options.initialComment).toBe(caption);
    expect(textOf(result)).toContain('Slack mrkdwn warning');
  });
});

describe('decodeBase64 / defaultFilename', () => {
  it('accepts a data: URI, the URL-safe alphabet, and line breaks', () => {
    const bytes = Buffer.from([0xfb, 0xff, 0xfe, 0x01]);
    expect(decodeBase64(`data:image/png;base64,${bytes.toString('base64')}`).equals(bytes)).toBe(true);
    expect(decodeBase64(bytes.toString('base64url')).equals(bytes)).toBe(true);
    expect(decodeBase64('aGVs\nbG8=').toString()).toBe('hello');
  });

  it('refuses what is not base64 rather than decoding garbage', () => {
    expect(() => decodeBase64('not base64!')).toThrow(/not valid base64/);
    expect(() => decodeBase64('abcde')).toThrow(/not valid base64/);
  });

  it('refuses more base64 than the gateway can carry, and points at source_url', () => {
    const big = Buffer.alloc(3 * 1024 * 1024 + 1).toString('base64');
    expect(() => decodeBase64(big)).toThrow(/pass source_url instead/);
  });

  it('names bytes by their magic number, then by content type', () => {
    expect(defaultFilename(PNG)).toBe('image.png');
    expect(defaultFilename(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image.jpg');
    expect(defaultFilename(Buffer.from('%PDF-1.7'))).toBe('document.pdf');
    expect(defaultFilename(Buffer.from('????'), 'image/webp')).toBe('image.webp');
    expect(defaultFilename(Buffer.from('????'))).toBe('file.bin');
  });
});

describe('fetchSource', () => {
  let server: HttpServer | null = null;
  afterEach(async () => {
    if (server) await new Promise((r) => server!.close(r));
    server = null;
  });

  async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
    server = createServer(handler);
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('refuses http, credentials, and private literals in production mode', async () => {
    await expect(fetchSource('http://example.com/a.png')).rejects.toThrow(/must be https/);
    await expect(fetchSource('https://u:p@example.com/a.png')).rejects.toThrow(/credentials/);
    await expect(fetchSource('https://127.0.0.1/a.png')).rejects.toThrow(/not globally routable/);
    await expect(fetchSource('https://[::1]/a.png')).rejects.toThrow(/not globally routable/);
    await expect(fetchSource('https://169.254.169.254/x')).rejects.toThrow(/not globally routable/);
    // IPv4-mapped IPv6, in both spellings, and a decimal IPv4 host.
    await expect(fetchSource('https://[::ffff:127.0.0.1]/a')).rejects.toThrow(/not globally routable/);
    await expect(fetchSource('https://[::ffff:7f00:1]/a')).rejects.toThrow(/not globally routable/);
    await expect(fetchSource('https://2130706433/a')).rejects.toThrow(/not globally routable/);
  });

  it('refuses a hostname that resolves to a private address', async () => {
    await expect(fetchSource('https://localhost/a.png')).rejects.toThrow(/not globally routable/);
  });

  it('returns the bytes, content type and filename', async () => {
    const base = await serve((req, res) => {
      res.writeHead(200, { 'content-type': 'image/png; charset=binary' });
      res.end(PNG);
    });
    const got = await fetchSource(`${base}/charts/progress.png?sig=1`, { insecureForTests: true });
    expect(got.bytes.equals(PNG)).toBe(true);
    expect(got.contentType).toBe('image/png');
    expect(got.filename).toBe('progress.png');
  });

  it('follows a bounded number of redirects', async () => {
    const base = await serve((req, res) => {
      const n = Number(req.url!.slice(1));
      if (n > 0) {
        res.writeHead(302, { location: `/${n - 1}` });
        res.end();
      } else {
        res.end('ok');
      }
    });
    expect((await fetchSource(`${base}/3`, { insecureForTests: true })).bytes.toString()).toBe('ok');
    await expect(fetchSource(`${base}/4`, { insecureForTests: true })).rejects.toThrow(
      /redirected more than 3 times/
    );
  });

  it('re-checks every redirect target as if it were the first URL', async () => {
    const base = await serve((req, res) => {
      const to: Record<string, string> = {
        '/creds': 'http://u:p@127.0.0.1/x',
        '/ftp': 'ftp://example.com/x',
      };
      res.writeHead(302, { location: to[req.url!] ?? '/' });
      res.end();
    });
    await expect(fetchSource(`${base}/creds`, { insecureForTests: true })).rejects.toThrow(
      /must not carry credentials/
    );
    await expect(fetchSource(`${base}/ftp`, { insecureForTests: true })).rejects.toThrow(
      /must be https/
    );
  });

  it('a redirect status with no Location is a failure, not a loop', async () => {
    const base = await serve((req, res) => {
      res.writeHead(302);
      res.end();
    });
    await expect(fetchSource(`${base}/a`, { insecureForTests: true })).rejects.toThrow(/HTTP 302/);
  });

  it('times out a server that never answers, and an endless error body does not hold it', async () => {
    const base = await serve((req, res) => {
      if (req.url === '/slow-error') {
        res.writeHead(403);
        res.write('x'); // and never end
        return;
      }
      // never answer
    });
    await expect(fetchSource(`${base}/hang`, { insecureForTests: true, timeoutMs: 100 })).rejects.toThrow(
      /timed out/
    );
    await expect(fetchSource(`${base}/slow-error`, { insecureForTests: true, timeoutMs: 5000 })).rejects.toThrow(
      /HTTP 403/
    );
  });

  it('drops a filename carrying control characters', async () => {
    const base = await serve((req, res) => res.end(PNG));
    const got = await fetchSource(`${base}/a%0Ab.png`, { insecureForTests: true });
    expect(got.filename).toBeUndefined();
  });

  it('caps the body, by header and as it streams', async () => {
    const base = await serve((req, res) => {
      if (req.url === '/declared') {
        res.writeHead(200, { 'content-length': '100' });
        res.end(Buffer.alloc(100));
      } else {
        res.writeHead(200);
        res.write(Buffer.alloc(60));
        res.end(Buffer.alloc(60));
      }
    });
    await expect(
      fetchSource(`${base}/declared`, { insecureForTests: true, maxBytes: 50 })
    ).rejects.toThrow(/limit is 50/);
    await expect(
      fetchSource(`${base}/chunked`, { insecureForTests: true, maxBytes: 100 })
    ).rejects.toThrow(/larger than the 100-byte limit/);
  });

  it('says what an expired signed URL looks like', async () => {
    const base = await serve((req, res) => {
      res.writeHead(403);
      res.end('AccessDenied');
    });
    await expect(fetchSource(`${base}/a.png`, { insecureForTests: true })).rejects.toThrow(
      /HTTP 403 — a signed URL that has expired/
    );
  });
});

describe('uploadFile (Slack wire)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('calls getUploadURLExternal, posts the bytes, completes with thread and caption', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('files.getUploadURLExternal')) {
        return Response.json({ ok: true, upload_url: 'https://files.slack.com/up/1', file_id: 'F1' });
      }
      if (url === 'https://files.slack.com/up/1') return new Response('OK');
      return Response.json({ ok: true, files: [{ id: 'F1', name: 'progress.png' }] });
    });
    const file = await uploadFile('https://slack.com/api', { Authorization: 'Bearer x' }, PNG, {
      channelId: 'D1',
      filename: 'progress.png',
      threadTs: '1.2',
      initialComment: 'hi',
      altText: 'chart',
    });
    expect(file.id).toBe('F1');
    const first = new URL(calls[0]!.url);
    expect(first.searchParams.get('filename')).toBe('progress.png');
    expect(first.searchParams.get('length')).toBe(String(PNG.length));
    expect(first.searchParams.get('alt_txt')).toBe('chart');
    expect(Buffer.from(calls[1]!.init!.body as Uint8Array).equals(PNG)).toBe(true);
    expect(JSON.parse(calls[2]!.init!.body as string)).toEqual({
      files: [{ id: 'F1' }],
      channel_id: 'D1',
      thread_ts: '1.2',
      initial_comment: 'hi',
    });
  });

  it('names the missing scope Slack reports', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ ok: false, error: 'missing_scope', needed: 'files:write' })
    );
    await expect(
      uploadFile('https://slack.com/api', {}, PNG, { channelId: 'C1', filename: 'a.png' })
    ).rejects.toThrow(/missing_scope — this call needs the OAuth scope: files:write/);
  });
});
