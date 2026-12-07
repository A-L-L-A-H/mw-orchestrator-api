import { createHash } from 'node:crypto';

/**
 * Identity of a prompt for telemetry, never its content.
 *
 * SHA-256 rather than a keyed MAC: there is no secret in this package that could survive a
 * database export, so a keyed hash would give a false impression of confidentiality. A digest
 * lets an operator count repeated prompts without reading them.
 */
export function promptDigest(prompt: string): string {
  return createHash('sha256').update(prompt).digest('hex');
}
