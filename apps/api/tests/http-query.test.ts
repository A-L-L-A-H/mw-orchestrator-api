import { describe, expect, it } from 'vitest';
import type { FastifyReply } from 'fastify';
import { readBoundedInteger, readIntegerOr, readPagination } from '../src/http/query.js';

/** A reply that records what a handler would have sent, so the failure branch is observable. */
function recordingReply() {
  const sent: { code?: number; body?: unknown } = {};
  const reply = {
    code(status: number) {
      sent.code = status;
      return reply;
    },
    send(body: unknown) {
      sent.body = body;
      return reply;
    },
  };
  return { reply: reply as unknown as FastifyReply, sent };
}

describe('query integer parsing', () => {
  it('treats absent and empty as "not supplied" rather than zero', () => {
    // This is the defect that motivated the module: `Number('')` is 0, so a cleared field came
    // back as "limit must be between 1 and 200" instead of simply using the default.
    expect(readIntegerOr(undefined, 'limit', 50)).toEqual({ value: 50 });
    expect(readIntegerOr('', 'limit', 50)).toEqual({ value: 50 });
  });

  it('accepts plain decimal integers, including a leading sign', () => {
    expect(readIntegerOr('25', 'limit', 50)).toEqual({ value: 25 });
    expect(readIntegerOr('-5', 'offset', 0)).toEqual({ value: -5 });
  });

  it('refuses the number shapes Number() would quietly accept', () => {
    // Each of these parses under Number() and would have reached the database as a different
    // number than the caller wrote.
    for (const raw of ['0x10', '1e5', ' 25 ', '25.5', '1_000', 'Infinity', '+7', 'abc']) {
      expect(readIntegerOr(raw, 'limit', 50), raw).toEqual({
        error: 'limit must be an integer',
      });
    }
  });

  it('refuses a repeated parameter instead of silently taking the first', () => {
    expect(readIntegerOr(['1', '2'], 'limit', 50)).toEqual({
      error: 'limit must be a single value',
    });
  });

  it('applies bounds with a message that names the actual limit', () => {
    expect(readBoundedInteger('0', 'limit', 1, 200)).toEqual({
      error: 'limit must be at least 1',
    });
    expect(readBoundedInteger('201', 'limit', 1, 200)).toEqual({
      error: 'limit must be at most 200',
    });
  });

  it('reports a required parameter that is missing', () => {
    expect(readBoundedInteger(undefined, 'limit', 1, 200)).toEqual({
      error: 'limit is required',
    });
  });

  it('refuses values beyond the safe integer range', () => {
    expect(readIntegerOr('99999999999999999999', 'offset', 0)).toEqual({
      error: 'offset must be an integer',
    });
  });
});

describe('readPagination', () => {
  it('defaults both values when the query is empty', () => {
    const { reply, sent } = recordingReply();
    expect(readPagination({ query: {} }, reply, { defaultLimit: 50, maxLimit: 200 })).toEqual({
      limit: 50,
      offset: 0,
    });
    expect(sent.code).toBeUndefined();
  });

  it('replies 400 with the standard envelope when limit is out of range', () => {
    const { reply, sent } = recordingReply();
    const page = readPagination({ query: { limit: '500' } }, reply, {
      defaultLimit: 50,
      maxLimit: 200,
    });
    expect(page).toBeNull();
    expect(sent).toEqual({
      code: 400,
      body: { success: false, error: 'limit must be at most 200' },
    });
  });

  it('replies 400 when offset is negative', () => {
    const { reply, sent } = recordingReply();
    const page = readPagination({ query: { offset: '-1' } }, reply, {
      defaultLimit: 50,
      maxLimit: 200,
    });
    expect(page).toBeNull();
    expect(sent).toEqual({
      code: 400,
      body: { success: false, error: 'offset must be at least 0' },
    });
  });

  it('tolerates a query object that is absent entirely', () => {
    const { reply } = recordingReply();
    expect(
      readPagination({ query: undefined }, reply, { defaultLimit: 20, maxLimit: 100 })
    ).toEqual({ limit: 20, offset: 0 });
  });
});
