import { describe, expect, it } from 'vitest';
import {
  encodeSseDone,
  encodeSseFrame,
  parseSseChunk,
  SSE_DONE,
  dialectRequest,
} from '../src/index.js';

describe('SSE framing', () => {
  it('encodes a JSON payload with the required blank line', () => {
    expect(encodeSseFrame({ hello: 'world' })).toBe('data: {"hello":"world"}\n\n');
  });

  it('encodes the terminal sentinel', () => {
    expect(encodeSseDone()).toBe(`data: ${SSE_DONE}\n\n`);
    expect(SSE_DONE).toBe('[DONE]');
  });

  it('parses a complete frame', () => {
    expect(parseSseChunk('data: {"a":1}\n\n')).toEqual({
      frames: [{ data: '{"a":1}' }],
      rest: '',
    });
  });

  it('keeps an incomplete frame as the tail', () => {
    const first = parseSseChunk('data: {"a":');
    expect(first.frames).toEqual([]);
    expect(first.rest).toBe('data: {"a":');

    const second = parseSseChunk(`${first.rest}1}\n\n`);
    expect(second.frames).toEqual([{ data: '{"a":1}' }]);
    expect(second.rest).toBe('');
  });

  it('handles two frames and a truncated third in one chunk', () => {
    const parsed = parseSseChunk('data: one\n\ndata: two\n\ndata: thr');
    expect(parsed.frames).toEqual([{ data: 'one' }, { data: 'two' }]);
    expect(parsed.rest).toBe('data: thr');
  });

  it('joins multi-line data fields', () => {
    expect(parseSseChunk('data: one\ndata: two\n\n')).toEqual({
      frames: [{ data: 'one\ntwo' }],
      rest: '',
    });
  });

  it('ignores heartbeat comments and named events are preserved', () => {
    const parsed = parseSseChunk(': keepalive\nevent: delta\ndata: {"t":1}\n\n');
    expect(parsed.frames).toEqual([{ event: 'delta', data: '{"t":1}' }]);
  });
});

describe('dialectRequest stream flag', () => {
  const request = { prompt: 'halo' };

  it('defaults to a non-streaming body', () => {
    expect(dialectRequest('openai', request, {}).body).toMatchObject({ stream: false });
  });

  it('sends stream: true only when asked', () => {
    expect(dialectRequest('openai', request, { stream: true }).body).toMatchObject({
      stream: true,
    });
  });

  it('does not add a stream field to the moonwitness dialect', () => {
    expect(dialectRequest('moonwitness', request, { stream: true }).body).not.toHaveProperty(
      'stream'
    );
  });
});
