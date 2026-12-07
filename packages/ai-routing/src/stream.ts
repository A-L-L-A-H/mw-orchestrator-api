/**
 * Minimal Server-Sent Events framing for provider streams.
 *
 * SSE looks trivial until a chunk boundary lands in the middle of a frame. A reader that calls
 * `split('\n\n')` per chunk silently drops half a token, and because the loss is rare it is
 * diagnosed as "the model sometimes skips words". `parseSseChunk` keeps the unterminated tail and
 * returns it, so the caller can prepend it to the next chunk.
 *
 * No dependency: the protocol here is a `data:` line followed by a blank line, which is the shape
 * every OpenAI-compatible provider uses for chat deltas.
 */

export interface SseFrame {
  readonly event?: string;
  readonly data: string;
}

export interface ParsedChunk {
  /** Complete frames in this chunk, including any completed from a previous tail. */
  readonly frames: readonly SseFrame[];
  /** Bytes after the last blank line; prepend to the next `parseSseChunk` call. */
  readonly rest: string;
}

export const SSE_DONE = '[DONE]';

/**
 * Splits one network chunk into complete frames plus the leftover tail.
 *
 * A line with no colon is accepted as a `data` line with an empty name, matching the common
 * `data: {...}` form. Comment lines (`: keepalive`) and unknown fields are ignored rather than
 * treated as errors: providers use them for heartbeats.
 */
export function parseSseChunk(buffer: string): ParsedChunk {
  const frames: SseFrame[] = [];
  // Normalise CRLF and lone CR to LF first. The SSE spec allows all three line endings, and a
  // `\r\n` pair can even be split across two chunks — normalising before the boundary scan means
  // the split pair still completes on the next call, because the retained tail ends in `\n`.
  let rest = buffer.replace(/\r\n?/gu, '\n');

  while (true) {
    const boundary = rest.indexOf('\n\n');
    if (boundary < 0) break;
    const block = rest.slice(0, boundary);
    rest = rest.slice(boundary + 2);

    let data: string | undefined;
    let event: string | undefined;
    for (const line of block.split('\n')) {
      if (line.length === 0 || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /u, '');
      if (field === 'data') data = data === undefined ? value : `${data}\n${value}`;
      else if (field === 'event') event = value;
    }
    if (data !== undefined) frames.push(event === undefined ? { data } : { event, data });
  }

  return { frames, rest };
}

/** One frame on the wire. The trailing blank line is not optional. */
export function encodeSseFrame(payload: unknown): string {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return `data: ${text}\n\n`;
}

/** The terminal frame every OpenAI-compatible client waits for. */
export function encodeSseDone(): string {
  return encodeSseFrame(SSE_DONE);
}
