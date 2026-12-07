import { createDecipheriv, pbkdf2Sync } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

/**
 * Reader for Magpie's sealed backup file (`magpie backup`, `.magpie-backup`).
 *
 * The file is JSON: an envelope naming how it was sealed, and the bundle encrypted with
 * AES-256-GCM under a key derived from the passphrase with PBKDF2-SHA256. The encrypted payload
 * is a JSON `Bundle`; only its usage log and quota history are gzipped inside it.
 *
 * The format is Magpie's own, not a published spec, so this reader is deliberately narrow: it
 * accepts the two envelope versions Magpie writes (1 and 2), refuses anything else rather than
 * guessing, and exposes the bundle as plain data. Nothing here writes a key anywhere — the
 * caller decides what to keep, and MoonWitness keeps no credential in its database.
 *
 * Reference: `internal/backup/backup.go` in `github.com/yetone/magpie` (MIT).
 */

const FORMAT = 'magpie-backup';
const KDF = 'pbkdf2-sha256';
const KEY_BYTES = 32;
const SALT_MIN_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const ITERATIONS_MIN = 100_000;
const ITERATIONS_MAX = 10_000_000;

export type MagpieBackupErrorKind = 'not_backup' | 'corrupt' | 'wrong_passphrase' | 'unsupported';

export class MagpieBackupError extends Error {
  readonly kind: MagpieBackupErrorKind;

  constructor(kind: MagpieBackupErrorKind, message: string) {
    super(message);
    this.name = 'MagpieBackupError';
    this.kind = kind;
  }
}

/** The provider row a Magpie backup carries. Only the fields MoonWitness maps are named. */
export interface MagpieProvider {
  readonly id: string;
  readonly name?: string;
  /** The upstream base URL Magpie posts to, when the provider has one. */
  readonly chat?: string;
  readonly anthropic?: string;
  readonly responses?: string;
  readonly gemini?: string;
  readonly models?: readonly string[];
  /** The provider's own key. Present only when the backup was made with keys. */
  readonly key?: string;
  readonly keys?: readonly { readonly key?: string; readonly baseUrl?: string }[];
  readonly off?: boolean;
}

/** The routing group a Magpie backup carries: named model sets with a routing rule. */
export interface MagpieGroup {
  readonly id: string;
  readonly name?: string;
  /** "provider/model[:effort]" or "group/<id>" entries, in the user's order. */
  readonly members?: readonly string[];
  readonly routing?: string;
}

/** A Magpie library part: instructions, MCP servers, skills and subagents the user wrote. */
export interface MagpieLibrary {
  readonly instructions?: readonly string[];
  readonly mcp?: readonly unknown[];
  readonly skills?: readonly unknown[];
  readonly subagents?: readonly unknown[];
}

/**
 * The decrypted bundle. Every field is optional because Magpie omits what the user left out:
 * sign-ins and usage history are opt-in, and the library is omitted by `--no-library`.
 */
export interface MagpieBundle {
  readonly version?: number;
  readonly created?: string;
  readonly app?: string;
  /** Whether the whole bundle carries credentials. A v2 bundle has per-part flags instead. */
  readonly keys?: boolean;
  readonly providers?: readonly MagpieProvider[];
  readonly groups?: readonly MagpieGroup[];
  readonly order?: readonly string[];
  readonly settings?: Record<string, unknown>;
  readonly profiles?: Record<string, unknown>;
  readonly agents?: Record<string, string>;
  readonly library?: MagpieLibrary;
  readonly searches?: readonly unknown[];
  readonly plugins?: readonly unknown[];
  readonly proxies?: readonly unknown[];
  readonly signIns?: unknown;
  readonly memory?: unknown;
  readonly usage?: unknown;
  readonly agentFiles?: unknown;
}

interface MagpieEnvelope {
  readonly format: string;
  readonly version: number;
  readonly kdf: string;
  readonly iterations: number;
  readonly salt: string;
  readonly nonce: string;
  readonly data: string;
}

function decodeBase64(value: unknown, what: string): Buffer {
  if (typeof value !== 'string') {
    throw new MagpieBackupError('corrupt', `The backup's ${what} is missing.`);
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length === 0) {
    throw new MagpieBackupError('corrupt', `The backup's ${what} is empty.`);
  }
  return decoded;
}

function parseEnvelope(raw: string): MagpieEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/u, ''));
  } catch {
    throw new MagpieBackupError(
      'not_backup',
      'This file is not a Magpie backup: it is not readable JSON.'
    );
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new MagpieBackupError('not_backup', 'This file is not a Magpie backup.');
  }
  const envelope = parsed as Record<string, unknown>;
  if (envelope.format !== FORMAT) {
    throw new MagpieBackupError('not_backup', 'This file is not a Magpie backup.');
  }
  return {
    format: FORMAT,
    version: Number(envelope.version),
    kdf: String(envelope.kdf ?? ''),
    iterations: Number(envelope.iterations),
    salt: String(envelope.salt ?? ''),
    nonce: String(envelope.nonce ?? ''),
    data: String(envelope.data ?? ''),
  };
}

/**
 * The additional authenticated data Magpie seals the payload with. It binds the ciphertext to
 * the envelope's own fields, so a backup cannot be re-labelled with another format or KDF.
 */
function additionalData(envelope: MagpieEnvelope, salt: Buffer): Buffer {
  return Buffer.from(
    `${envelope.format}/${envelope.version}/${envelope.kdf}/${envelope.iterations}/${salt.toString('hex')}`,
    'utf8'
  );
}

/**
 * Opens a sealed Magpie backup and returns its bundle.
 *
 * The passphrase is used to derive the key and is never stored, logged or returned. A wrong
 * passphrase and a damaged file are told apart, because Magpie's own sync uses that difference
 * to rebuild a damaged bundle from the machine that still has it.
 */
export function openMagpieBackup(raw: string, passphrase: string): MagpieBundle {
  const envelope = parseEnvelope(raw);
  if (envelope.version !== 1 && envelope.version !== 2) {
    throw new MagpieBackupError(
      'unsupported',
      `This backup was made by a newer Magpie (format version ${envelope.version}); update Magpie to read it.`
    );
  }
  if (envelope.kdf !== KDF) {
    throw new MagpieBackupError(
      'unsupported',
      `This backup uses an unknown key derivation (${envelope.kdf || 'none'}); MoonWitness reads only ${KDF}.`
    );
  }
  if (
    !Number.isInteger(envelope.iterations) ||
    envelope.iterations < ITERATIONS_MIN ||
    envelope.iterations > ITERATIONS_MAX
  ) {
    throw new MagpieBackupError('corrupt', 'The backup reports an unusable key derivation cost.');
  }

  const salt = decodeBase64(envelope.salt, 'salt');
  const nonce = decodeBase64(envelope.nonce, 'nonce');
  const data = decodeBase64(envelope.data, 'sealed data');
  if (salt.length < SALT_MIN_BYTES || nonce.length !== NONCE_BYTES || data.length <= TAG_BYTES) {
    throw new MagpieBackupError('corrupt', 'The backup is damaged and cannot be opened.');
  }

  const key = pbkdf2Sync(passphrase, salt, envelope.iterations, KEY_BYTES, 'sha256');
  let plain: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(additionalData(envelope, salt));
    decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
    plain = Buffer.concat([
      decipher.update(data.subarray(0, data.length - TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
    // A failed authentication is either the wrong passphrase or a changed file. The two are not
    // distinguishable from the ciphertext alone, so the caller is told the passphrase did not open it.
    throw new MagpieBackupError('wrong_passphrase', 'The passphrase did not open this backup.');
  }

  let bundle: unknown;
  try {
    bundle = JSON.parse(plain.toString('utf8'));
  } catch {
    throw new MagpieBackupError('corrupt', 'The backup opened but its contents are damaged.');
  }
  if (typeof bundle !== 'object' || bundle === null) {
    throw new MagpieBackupError('corrupt', 'The backup opened but its contents are damaged.');
  }
  return bundle as MagpieBundle;
}

/**
 * The usage history a bundle carries, uncompressed.
 *
 * Magpie gzips the usage log and the quota history separately inside the bundle. A bundle
 * without usage history — the usual case, since a sync's backup leaves it out — returns an
 * empty history rather than an error.
 */
export function magpieUsageHistory(bundle: MagpieBundle): {
  readonly calls: number;
  readonly log: string;
} {
  const usage = bundle.usage;
  if (typeof usage !== 'object' || usage === null) return { calls: 0, log: '' };
  const record = usage as { calls?: unknown; log?: unknown };
  const calls = typeof record.calls === 'number' ? record.calls : 0;
  if (typeof record.log !== 'string' || record.log.length === 0) return { calls, log: '' };
  try {
    return { calls, log: gunzipSync(Buffer.from(record.log, 'base64')).toString('utf8') };
  } catch {
    return { calls, log: '' };
  }
}

/**
 * Whether a bundle carries credentials.
 *
 * A v2 bundle states it per part (`providersKeys`, `settingsKeys`, `libraryKeys`); an older one
 * has the single whole-bundle `keys` flag. The parts are checked individually so a bundle that
 * carries settings but not provider keys is not mistaken for one that carries no keys at all.
 */
export function magpieCredentialScope(bundle: MagpieBundle): {
  readonly providers: boolean;
  readonly settings: boolean;
  readonly library: boolean;
  readonly signIns: boolean;
} {
  const record = bundle as Record<string, unknown>;
  const whole = bundle.keys === true;
  const part = (value: unknown): boolean => (typeof value === 'boolean' ? value : whole);
  return {
    providers: part(record.providersKeys),
    settings: part(record.settingsKeys),
    library: part(record.libraryKeys),
    signIns: bundle.signIns !== undefined && bundle.signIns !== null,
  };
}

/**
 * The provider keys a bundle carries, if any.
 *
 * These are plaintext upstream credentials. MoonWitness never stores them in its database, so
 * this exists only to hand them to the operator's own secret store.
 */
export function magpieProviderKeys(bundle: MagpieBundle): readonly string[] {
  const found: string[] = [];
  for (const provider of bundle.providers ?? []) {
    if (typeof provider.key === 'string' && provider.key.length > 0) found.push(provider.key);
    for (const entry of provider.keys ?? []) {
      if (typeof entry.key === 'string' && entry.key.length > 0) found.push(entry.key);
    }
  }
  return found;
}
