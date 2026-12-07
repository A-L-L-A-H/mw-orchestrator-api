import type { FastifyReply } from 'fastify';

/**
 * One integer reader for query strings, because `Number()` is the wrong tool and every route
 * that used it got a different answer for the same input.
 *
 * `Number('')` is `0`, so `?limit=` validated as "out of range" instead of "use the default" —
 * an operator clearing a filter got a 400. `Number('0x10')` is `16` and `Number(' 25 ')` is `25`,
 * so the same query string behaved differently depending on which route received it. And
 * `Number('1e5')` is `100000`, which only fails because a `<= max` check happens to catch it.
 *
 * The regex is deliberately narrow: decimal digits with an optional sign, nothing else. A query
 * string is data from outside, so "close enough to a number" is not a standard worth keeping.
 */
const INTEGER_PATTERN = /^-?\d+$/u;

type IntegerOutcome = { readonly value: number } | { readonly error: string };

function readInteger(
  raw: unknown,
  name: string,
  fallback: number | undefined,
  min: number | undefined,
  max: number | undefined
): IntegerOutcome {
  // Absent and empty are both "not supplied": a blank value in a URL is what a cleared form
  // field looks like, and treating it as zero turns a harmless request into a 400.
  if (raw === undefined || raw === null || raw === '') {
    if (fallback === undefined) return { error: `${name} is required` };
    return { value: fallback };
  }
  // Repeated parameters arrive as an array. Accepting the first one would silently ignore the
  // rest; refusing is the only answer that cannot be misinterpreted.
  if (typeof raw !== 'string') return { error: `${name} must be a single value` };
  if (!INTEGER_PATTERN.test(raw)) return { error: `${name} must be an integer` };

  const value = Number(raw);
  if (!Number.isSafeInteger(value)) return { error: `${name} must be an integer` };
  if (min !== undefined && value < min) return { error: `${name} must be at least ${min}` };
  if (max !== undefined && value > max) return { error: `${name} must be at most ${max}` };
  return { value };
}

/** A required bounded integer query parameter, or the reason it cannot be used. */
export function readBoundedInteger(
  raw: unknown,
  name: string,
  min: number,
  max: number
): IntegerOutcome {
  return readInteger(raw, name, undefined, min, max);
}

/** An optional bounded integer query parameter; `fallback` applies when it is absent or empty. */
export function readIntegerOr(
  raw: unknown,
  name: string,
  fallback: number,
  min?: number,
  max?: number
): IntegerOutcome {
  return readInteger(raw, name, fallback, min, max);
}

/**
 * Reads `limit` and `offset` together, replying 400 and returning null when either is unusable.
 *
 * Returning null *after* replying is the same contract as `requireCompany`: the caller writes
 *
 * ```ts
 * const page = readPagination(req, reply, { defaultLimit: 50, maxLimit: 200 });
 * if (!page) return reply;
 * ```
 *
 * and cannot forget the reply, because the failure branch has already sent it.
 */
export function readPagination(
  request: { readonly query: unknown },
  reply: FastifyReply,
  options: { readonly defaultLimit: number; readonly maxLimit: number; readonly maxOffset?: number }
): { readonly limit: number; readonly offset: number } | null {
  const query = (
    typeof request.query === 'object' && request.query !== null ? request.query : {}
  ) as Record<string, unknown>;

  const limit = readIntegerOr(query.limit, 'limit', options.defaultLimit, 1, options.maxLimit);
  if ('error' in limit) {
    reply.code(400).send({ success: false, error: limit.error });
    return null;
  }
  const offset = readIntegerOr(query.offset, 'offset', 0, 0, options.maxOffset ?? 100_000);
  if ('error' in offset) {
    reply.code(400).send({ success: false, error: offset.error });
    return null;
  }
  return { limit: limit.value, offset: offset.value };
}
