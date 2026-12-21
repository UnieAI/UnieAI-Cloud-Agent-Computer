/**
 * exec/utf8-chunks.mjs — decode a process's output chunks as ONE UTF-8 stream.
 *
 * A pipe hands out bytes in whatever slices the kernel had ready, so a
 * multi-byte character (every CJK character, every emoji) is routinely cut in
 * two. Decoding each chunk on its own (`chunk.toString("utf8")`, what the exec
 * and process streams did) turns both halves into U+FFFD, and the text is
 * damaged for good before it reaches the caller. One StringDecoder per stream
 * keeps the incomplete tail until the next chunk completes it; `end()` flushes
 * what is left when the process exits.
 */
import { StringDecoder } from "node:string_decoder";

export function chunkDecoder() {
  const decoder = new StringDecoder("utf8");
  return {
    /** The text this chunk completes ("" when it only started a character). */
    write(chunk) {
      if (typeof chunk === "string") return decoder.end() + chunk;
      if (Buffer.isBuffer(chunk) || ArrayBuffer.isView(chunk)) return decoder.write(chunk);
      return decoder.end() + String(chunk);
    },
    /** Whatever was still pending (an incomplete character becomes U+FFFD). */
    end() {
      return decoder.end();
    },
  };
}
