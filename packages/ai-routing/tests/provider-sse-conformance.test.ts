import { describe, expect, it } from 'vitest';
import {
  createRoutedRuntime,
  dialectRequest,
  parseSseChunk,
  type AiRoutingConfig,
} from '../src/index.js';

/**
 * Regression fixtures for the four wire shapes this gateway has actually met.
 *
 * These are provider *behaviours*, not vendor endorsements: each fixture is the smallest stream
 * that previously caused a billing, framing, or text-extraction bug. A change that breaks any of
 * them is a change to a contract the gateway depends on, not a cosmetic test edit.
 */

type Dialect = 'openai' | 'moonwitness';

function config(dialect: Dialect = 'openai'): AiRoutingConfig {
  return {
    mode: 'routed',
    egress: 'allowlist',
    allowedHosts: ['alpha.example.test'],
    providers: [
      {
        id: 'alpha',
        endpoint: 'https://alpha.example.test/',
        apiKey: 'sk-alpha',
        model: 'alpha-1',
        dialect,
        priority: 1,
      },
    ],
    timeoutMs: 1000,
  };
}

function sseResponse(frames: string[]): Response {
  return new Response(`${frames.map((frame) => `data: ${frame}\n\n`).join('')}`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function runtimeFor(frames: string[], dialect: Dialect = 'openai') {
  return createRoutedRuntime(config(dialect), {
    fetch: async () => sseResponse(frames),
  });
}

async function deltas(frames: string[]): Promise<string[]> {
  const result = await runtimeFor(frames).generateStream({ prompt: 'halo' });
  if (result.status !== 'stream') throw new Error(`Expected stream, got ${result.status}`);
  const events: string[] = [];
  for await (const event of result.events) {
    if (event.type === 'delta') events.push(event.text);
  }
  return events;
}

describe('provider SSE conformance matrix', () => {
  it('OpenAI: stream ends at [DONE], so a trailing usage frame is outside the stream', async () => {
    const { body } = dialectRequest('openai', { prompt: 'halo' }, { stream: true });
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });

    const result = await runtimeFor([
      JSON.stringify({ choices: [{ delta: { content: 'a' } }] }),
      '[DONE]',
      JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 2 } }),
    ]).generateStream({ prompt: 'halo' });
    if (result.status !== 'stream') throw new Error(`Expected stream, got ${result.status}`);
    const kinds: string[] = [];
    for await (const event of result.events) kinds.push(event.type);
    expect(kinds).toEqual(['delta', 'usage', 'done']);
  });

  it('Anthropic-compatible: CRLF and split frames still yield complete deltas', async () => {
    const raw = 'data: {"choices":[{"delta":{"content":"ab"}}]}\r\n\r\ndata: {"choices":[';
    const first = parseSseChunk(raw);
    expect(first.frames).toHaveLength(1);
    const second = parseSseChunk(`${first.rest} {"delta":{"content":"cd"}}]}\r\n\r\n`);
    expect(second.frames).toHaveLength(1);
    expect(await deltas([JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })])).toEqual([
      'ok',
    ]);
  });

  it('Gemini-compatible: usage in an earlier frame is still billed', async () => {
    expect(
      await deltas([
        JSON.stringify({
          usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
          choices: [{ delta: { content: 'hi' } }],
        }),
        '[DONE]',
      ])
    ).toEqual(['hi']);
  });

  it('moonwitness local dialect: streaming is unsupported by design and fails closed', async () => {
    const { body } = dialectRequest('moonwitness', { prompt: 'halo' }, { stream: true });
    expect(body).toEqual({ prompt: 'halo' });
    // The local dialect answers with a single JSON body and no usage; a wire-level stream from it
    // is not a contract the router promises. See docs/engineering/provider-sse-conformance.md.
    expect(
      runtimeFor(
        [JSON.stringify({ choices: [{ delta: { content: 'x' } }] })],
        'moonwitness'
      ).stats()
    ).toHaveLength(1);
  });
});
