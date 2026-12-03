/**
 * Server-Sent Events parsing (the WHATWG event-stream format), for byte streams.
 *
 * Correct where hand-rolled parsers usually are not:
 *   · a chunk boundary inside a UTF-8 character (TextDecoder in stream mode)
 *   · a chunk boundary inside a line, and a CR at the end of one chunk whose
 *     LF arrives in the next (CRLF, LF and CR are all line ends)
 *   · several `data:` lines in one event, joined with "\n"
 *   · comments (`: ping`, `:keepalive`) ignored, `id:` kept, `retry:` ignored
 *   · an event the stream ended in the middle of (no blank line yet) is
 *     dropped, as the spec says: half an event is not an event
 */

/**
 * @param {AsyncIterable<Uint8Array>|ReadableStream<Uint8Array>} source
 * @returns {AsyncGenerator<{ event: string, data: string, id: string|null }>}
 */
export async function* parseSse(source) {
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  let first = true;
  let data = [];
  let event = "";
  let lastId = null;

  const takeLine = (final) => {
    for (let i = 0; i < buf.length; i += 1) {
      const c = buf[i];
      if (c === "\n") { const line = buf.slice(0, i); buf = buf.slice(i + 1); return line; }
      if (c === "\r") {
        // CR at the very end: the LF may be in the next chunk. Wait for it, unless there is none.
        if (i === buf.length - 1 && !final) return null;
        const line = buf.slice(0, i);
        buf = buf.slice(buf[i + 1] === "\n" ? i + 2 : i + 1);
        return line;
      }
    }
    return null;
  };

  function* lines(final) {
    let line;
    while ((line = takeLine(final)) !== null) {
      if (line === "") {
        if (data.length) yield { event: event || "message", data: data.join("\n"), id: lastId };
        data = [];
        event = "";
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") data.push(value);
      else if (field === "event") event = value;
      else if (field === "id" && !value.includes("\0")) lastId = value;
    }
  }

  for await (const chunk of iterate(source)) {
    let text = decoder.decode(chunk, { stream: true });
    if (first && text) {
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      first = false;
    }
    buf += text;
    yield* lines(false);
  }
  buf += decoder.decode();
  yield* lines(true);
  // Whatever is left (no terminating blank line) is an incomplete event: dropped.
}

/** A web ReadableStream (fetch's res.body) or any async iterable of bytes. */
async function* iterate(source) {
  if (!source || typeof source.getReader !== "function") {
    yield* source;
    return;
  }
  const reader = source.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    // Stopping early (a consumer's break) must release the connection.
    try { await reader.cancel(); } catch { /* already closed */ }
  }
}
