import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

/**
 * Answer a request whose response stream ended without answering it.
 *
 * An upstream replies to a POST as SSE and sends its headers before the tool
 * has finished. If its process dies after that (a bundle replaced by a deploy,
 * a crash, an edge closing the stream), the body ends or errors, and the SDK's
 * client reports that to `onerror` and to nobody else. The request stays
 * pending until its own timeout: two minutes by default, and longer on the slugs
 * that declare a longer `timeoutMs`, for an answer that cannot arrive.
 *
 * So the body is passed through unchanged, and when it is over one JSON-RPC
 * error for that request's id is appended: `-32000`, the SDK's own code for a
 * connection that closed under a request. Only that request fails. The client
 * and its transport are shared, and closing either would fail everybody else's.
 *
 * It is appended whether or not the answer already went by. The client has
 * forgotten the id by then and drops the message, which is cheaper than parsing
 * a multi-megabyte result a second time to find out.
 *
 * Left alone:
 *
 * - A stream that carried an SSE event id. The SDK resumes one with a GET, so
 *   its end is not the end of the request.
 * - A stream ended by the request's own signal. That is a caller leaving or a
 *   deadline passing, and whoever fired it reports it.
 * - Anything that is not one JSON-RPC request answered with `200` SSE.
 */
export function answerIfCut(
  response: Response,
  init: { body?: unknown; signal?: AbortSignal | null },
): Response {
  const source = response.body;
  if (!response.ok || !source || !isEventStream(response)) return response;
  const id = requestId(init.body);
  if (id === undefined) return response;

  const reader = source.getReader();
  const ids = new EventIdScanner();
  const finish = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    // The blank line ends whatever event the cut left open.
    if (!ids.seen) {
      controller.enqueue(
        new TextEncoder().encode(
          `\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, error: CUT })}\n\n`,
        ),
      );
    }
    controller.close();
  };

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) return finish(controller);
        ids.scan(value);
        controller.enqueue(value);
      } catch (err) {
        if (init.signal?.aborted || ids.seen) controller.error(err);
        else finish(controller);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * `data` is how strad tells its own error from a `-32000` an upstream sent, and
 * "socket hang up" is what `errorKind()` reads as `upstream_unavailable`.
 */
const CUT = {
  code: ErrorCode.ConnectionClosed,
  message:
    "socket hang up: the upstream went away before answering, so whether the request took effect is unknown",
  data: { strad: "response_stream_cut" },
};

/** Is this the error `answerIfCut` appended? */
export function isStreamCut(err: unknown): boolean {
  return (
    err instanceof McpError &&
    err.code === ErrorCode.ConnectionClosed &&
    (err.data as { strad?: unknown } | undefined)?.strad === CUT.data.strad
  );
}

function isEventStream(response: Response): boolean {
  return (response.headers.get("content-type") ?? "")
    .toLowerCase()
    .startsWith("text/event-stream");
}

/** The id of the one request in this body; undefined for anything else. */
function requestId(body: unknown): string | number | undefined {
  if (typeof body !== "string") return undefined;
  try {
    const message = JSON.parse(body) as { id?: unknown; method?: unknown };
    return typeof message.method === "string" &&
      (typeof message.id === "string" || typeof message.id === "number")
      ? message.id
      : undefined;
  } catch {
    return undefined;
  }
}

const LF = 10;
const CR = 13;
const ID_FIELD = [..."id:"].map((c) => c.charCodeAt(0));

/**
 * Has any line of this stream been an `id:` field?
 *
 * Hops from line break to line break, because one `data:` line can be
 * megabytes. A line's first bytes may arrive in different chunks, so how many
 * of them have matched is carried over.
 */
class EventIdScanner {
  seen = false;
  /** Bytes of `id:` matched on the current line; -1 once it is another field. */
  private matched = 0;

  scan(chunk: Uint8Array): void {
    let at = 0;
    while (!this.seen && at < chunk.length) {
      if (this.matched === -1) {
        const lf = chunk.indexOf(LF, at);
        if (lf === -1) return;
        at = lf + 1;
        this.matched = 0;
        continue;
      }
      const byte = chunk[at++]!;
      if (byte === ID_FIELD[this.matched]) {
        this.matched += 1;
        this.seen = this.matched === ID_FIELD.length;
      } else {
        this.matched = byte === LF || byte === CR ? 0 : -1;
      }
    }
  }
}
