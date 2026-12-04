/**
 * Byte-counted response body readers shared by the fetch tiers and the map
 * client. The cap bounds memory *while reading*: exceeding it cancels the
 * stream instead of buffering the whole body first.
 */

import { WebToolsError } from "../errors.ts";

export interface CappedBody {
  bytes: Uint8Array;
  /** True when the body exceeded the cap and the stream was cancelled. */
  truncated: boolean;
}

/** Read at most `capBytes`; on overflow cancel the stream and report it. */
export async function readBodyUpTo(response: Response, capBytes: number, signal?: AbortSignal): Promise<CappedBody> {
  if (!response.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    if (signal?.aborted) throw new WebToolsError("E_CANCELLED", "Cancelled");
    const { done, value } = await readChunk(reader, signal);
    if (done) break;
    total += value.byteLength;
    if (total > capBytes) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors
      }
      // Keep the head of the chunk that crossed the cap: a single large chunk
      // must still yield the leading bytes (e.g. a provider error message).
      const accepted = capBytes - (total - value.byteLength);
      if (accepted > 0) chunks.push(value.subarray(0, accepted));
      return { bytes: concat(chunks, Math.min(total, capBytes)), truncated: true };
    }
    chunks.push(value);
  }
  return { bytes: concat(chunks, total), truncated: false };
}

/** Read a body that must fit `capBytes`; overflow raises `E_RAW_TOO_LARGE`. */
export async function readBodyCapped(response: Response, capBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
  const { bytes, truncated } = await readBodyUpTo(response, capBytes, signal);
  if (truncated) {
    throw new WebToolsError(
      "E_RAW_TOO_LARGE",
      `Raw decompressed body exceeds the safety cap of ${capBytes} bytes (decompression bomb protection)`,
      { hint: "This safety cap is independent of the per-call maxChars content cap; it bounds raw response size before extraction (operator env: PI_WEB_TOOLS_RAW_BODY_MAX_BYTES)." },
    );
  }
  return bytes;
}

/**
 * An aborted body read must stay an abort (cancellation or timeout), never
 * surface as an upstream/network failure. A caller-aborted signal means the
 * user cancelled; an AbortError from the transport's own timeout signal means
 * the timeout fired after the response headers arrived.
 */
async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal): Promise<ReadableStreamReadResult<Uint8Array>> {
  try {
    return await reader.read();
  } catch (err) {
    if (signal?.aborted) throw new WebToolsError("E_CANCELLED", "Cancelled");
    const e = err as Error;
    if (e.name === "AbortError" || e.name === "TimeoutError" || /abort/i.test(e.message)) {
      throw new WebToolsError("E_TIMEOUT", "Request timed out while reading the response body", {
        hint: "The response body was not received in time; raise PI_WEB_TOOLS_TIMEOUT_MS or lower the requested limit.",
      });
    }
    throw err;
  }
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
