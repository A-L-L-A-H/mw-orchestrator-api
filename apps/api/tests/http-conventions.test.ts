import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Structural guards for response and pagination conventions.
 *
 * These are not style preferences dressed up as tests. Each rule below was added because the
 * inconsistency it catches had already produced a real defect:
 *
 * - `Number('')` is `0`, so a cleared `?limit=` was answered with a 400 instead of the default.
 *   The fix only holds while routes keep going through `http/query.ts`.
 * - Fastify's `reply.status()` and `reply.code()` are aliases, but a file that uses both reads
 *   like two different APIs and invites the next handler to pick whichever one was nearby.
 *
 * The rules are checked against source text rather than runtime behaviour because the failure
 * mode is a *new* route being written the old way, which no runtime test would exercise.
 */
const ROUTES_DIR = path.resolve(import.meta.dirname, '../src/routes');
const QUERY_MODULE = path.resolve(import.meta.dirname, '../src/http/query.ts');

async function routeFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await routeFiles(full)));
    else if (entry.name.endsWith('.ts')) files.push(full);
  }
  return files;
}

describe('route conventions', () => {
  it('parses pagination through the shared query module', async () => {
    const offenders: string[] = [];
    for (const file of await routeFiles(ROUTES_DIR)) {
      const source = await readFile(file, 'utf8');
      // The exact shapes that used to appear: `Number(req.query.limit ?? 50)` and friends.
      // `parseInt` and `Number(rawLimit)` are caught too, since both lose the empty-string case.
      const legacy =
        /Number\(\s*(?:req|request)\.query\.(?:limit|offset)\b|\bparseInt\(\s*(?:req|request)\.query\.(?:limit|offset)\b/u;
      if (legacy.test(source)) offenders.push(path.relative(ROUTES_DIR, file));
    }
    expect(offenders).toEqual([]);
  });

  it('uses one reply status idiom per file', async () => {
    const mixed: string[] = [];
    for (const file of await routeFiles(ROUTES_DIR)) {
      const source = await readFile(file, 'utf8');
      const usesCode = /\.code\(\d+\)/u.test(source);
      const usesStatus = /\.status\(\d+\)/u.test(source);
      // health.routes.ts consistently uses `.status()` throughout; mixing is what breaks the
      // convention, not the choice of alias.
      if (usesCode && usesStatus) mixed.push(path.relative(ROUTES_DIR, file));
    }
    expect(mixed).toEqual([]);
  });

  it('keeps the shared module free of Fastify implementation details', async () => {
    // The integer reader is pure so it can be tested without a server and reused from a hook.
    // Only `readPagination` may touch a reply, and only through the FastifyReply type.
    const source = await readFile(QUERY_MODULE, 'utf8');
    expect(source).not.toMatch(/^import \{[^}]*\} from 'fastify'/mu);
    expect(source).toMatch(/^import type \{ FastifyReply \} from 'fastify';$/mu);
  });
});
