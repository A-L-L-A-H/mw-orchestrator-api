import { MAX_RESPONSE_LENGTH, type StreamUsage, type WireDialect } from './types.js';

/**
 * Where a provider's chat completion lives, and how the response is read back.
 *
 * Two dialects cover everything in use here. `moonwitness` is the shape this repository's own
 * local runtime serves; `openai` is what every hosted provider speaks. Keeping the difference in
 * one module means adding a provider does not require touching the routing loop.
 */
export type DialectName = WireDialect;

export const DIALECTS: readonly DialectName[] = ['moonwitness', 'openai'];

/**
 * Builds the request URL for one provider.
 *
 * The provider endpoint is the *origin* (`http://127.0.0.1:11434`, `https://api.example.test`)
 * and the dialect appends its path. Composing in one place matters: a provider row stores a
 * path segment for the local runner, and appending `/chat/completions` to a stored
 * `/v1/generate` would produce `/v1/generate/chat/completions`, which no server serves.
 */
export function dialectRequestUrl(endpoint: URL, dialect: DialectName): URL {
  const path = dialect === 'openai' ? '/v1/chat/completions' : '/v1/generate';
  // `new URL(path, base)` would discard a base path, and string concatenation double-slashes
  // when the base already ends in `/`. Resolve against the origin explicitly instead.
  return new URL(path, `${endpoint.protocol}//${endpoint.host}/`);
}

export interface RequestPayload {
  readonly body: Record<string, unknown>;
  readonly headers: Record<string, string>;
}

/**
 * Builds the JSON body and headers for one attempt.
 *
 * The API key is placed on this object rather than passed separately so it cannot be
 * forgotten by a caller, and so the caller never needs to know the header name.
 */
export interface DialectRequestOptions {
  readonly maxTokens?: number;
  /**
   * Ask the provider for a token stream. Only the `openai` dialect has a stream contract; the
   * `moonwitness` dialect answers with one JSON body either way, so it never receives the flag.
   */
  readonly stream?: boolean;
}

export function dialectRequest(
  dialect: DialectName,
  request: { readonly prompt: string; readonly model?: string; readonly apiKey?: string },
  options: DialectRequestOptions
): RequestPayload {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json',
  };
  if (request.apiKey !== undefined && request.apiKey.length > 0) {
    headers.authorization = `Bearer ${request.apiKey}`;
  }

  if (dialect === 'openai') {
    const streaming = options.stream === true;
    const body: Record<string, unknown> = {
      messages: [{ role: 'user', content: request.prompt }],
      stream: streaming,
    };
    if (streaming) {
      // Without this, OpenAI-compatible providers omit the usage block from a stream and the
      // gateway would bill every streamed completion at zero.
      body.stream_options = { include_usage: true };
    }
    if (request.model !== undefined && request.model.length > 0) body.model = request.model;
    if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens;
    return { body, headers };
  }

  const body: Record<string, unknown> = { prompt: request.prompt };
  if (request.model !== undefined && request.model.length > 0) body.model = request.model;
  return { body, headers };
}

export type ExtractedText =
  { readonly text: string; readonly usage?: StreamUsage } | { readonly error: string };

/** Reads a provider `usage` block, tolerating the missing and malformed forms seen in practice. */
export function extractUsage(value: unknown): StreamUsage | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const read = (key: string): number | undefined => {
    const entry = record[key];
    return typeof entry === 'number' && Number.isInteger(entry) && entry >= 0 ? entry : undefined;
  };
  const prompt = read('prompt_tokens');
  const completion = read('completion_tokens');
  const total = read('total_tokens');
  if (prompt === undefined && completion === undefined && total === undefined) return undefined;
  return {
    ...(prompt === undefined ? {} : { prompt_tokens: prompt }),
    ...(completion === undefined ? {} : { completion_tokens: completion }),
    ...(total === undefined ? {} : { total_tokens: total }),
  };
}

function bounded(text: string): ExtractedText {
  if (text.length === 0) return { error: 'provider returned empty text' };
  if (text.length > MAX_RESPONSE_LENGTH) return { error: 'provider response exceeded the limit' };
  return { text };
}

/**
 * Reads the generated text out of a provider response.
 *
 * Returns a reason instead of throwing. The routing loop treats every failure as one settled
 * attempt and tries the next provider, so a malformed body must be a value it can record, not
 * an exception that escapes the loop and skips the breaker accounting.
 */
export function dialectExtract(dialect: DialectName, body: unknown): ExtractedText {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { error: 'provider response is not a JSON object' };
  }
  const record = body as Record<string, unknown>;

  if (dialect === 'openai') {
    const choices = record.choices;
    if (!Array.isArray(choices) || choices.length === 0) {
      return { error: 'provider response has no choices' };
    }
    const first: unknown = choices[0];
    if (typeof first !== 'object' || first === null) {
      return { error: 'provider response choice is not an object' };
    }
    const message = (first as Record<string, unknown>).message;
    if (typeof message !== 'object' || message === null) {
      return { error: 'provider response choice has no message' };
    }
    const content = (message as Record<string, unknown>).content;
    if (typeof content !== 'string') return { error: 'provider response content is not text' };
    const boundedResult = bounded(content);
    if ('text' in boundedResult) {
      const usage = extractUsage(record.usage);
      return usage === undefined ? boundedResult : { text: boundedResult.text, usage };
    }
    return boundedResult;
  }

  const text = record.text;
  if (typeof text !== 'string') return { error: 'provider response has no text' };
  const boundedResult = bounded(text);
  if ('text' in boundedResult) {
    const usage = extractUsage(record.usage);
    return usage === undefined ? boundedResult : { text: boundedResult.text, usage };
  }
  return boundedResult;
}

/** Never logs the value: only whether a key is present. Used in error messages and reviews. */
export function describeCredential(apiKey: string | undefined): string {
  return apiKey === undefined || apiKey.length === 0 ? 'no credential' : 'credential configured';
}
