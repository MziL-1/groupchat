/**
 * One SSE frame as handed to an adapter by the injected stream factory.
 * Kept here (and re-exported by `opencode.ts`) so the transport and the
 * adapter can evolve independently without breaking existing importers.
 */
export interface SseEvent {
  event: string;
  data: any;
}

/**
 * Injection point for the SSE transport: tests fake it; the default
 * implementation hand-parses a `fetch` event stream (no third-party lib).
 * `onError` means "this stream is gone": the adapter drops it and reopens
 * the stream itself with backoff, so a factory must report an error only
 * when it will NOT reconnect on its own. Replayed events arrive through the
 * same `onEvent` callback, and the adapter's `Set<messageId>` makes those
 * replays idempotent.
 */
export type SseFactory = (
  url: string,
  onEvent: (ev: SseEvent) => void,
  onError: () => void,
) => { close(): void };

/** Dispatch one `event:`/`data:` frame (SSE comment lines are skipped). */
export function dispatchFrame(
  frame: string,
  onEvent: (ev: SseEvent) => void,
): void {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") dataLines.push(value);
  }
  if (dataLines.length === 0) return;
  let data: any = dataLines.join("\n");
  try {
    data = JSON.parse(data);
  } catch {
    // keep the raw string when the payload is not JSON
  }
  onEvent({ event, data });
}

/**
 * Default SSE transport: hand-rolled `fetch` stream parsing, no
 * third-party dependency. Aborting via `close()` silences `onError`;
 * a premature stream end counts as a dropped connection.
 */
export function openEventStream(
  url: string,
  onEvent: (ev: SseEvent) => void,
  onError: () => void,
  fetchFn: typeof fetch,
  headers: Record<string, string> = { accept: "text/event-stream" },
): { close(): void } {
  const ac = new AbortController();
  void (async () => {
    try {
      const res = await fetchFn(url, {
        headers,
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`SSE 握手失败: HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let end = buf.indexOf("\n\n");
        while (end !== -1) {
          dispatchFrame(buf.slice(0, end), onEvent);
          buf = buf.slice(end + 2);
          end = buf.indexOf("\n\n");
        }
      }
    } catch {
      // fall through: a transport error also ends the stream
    }
    if (!ac.signal.aborted) onError();
  })();
  return {
    close: () => {
      ac.abort();
    },
  };
}
