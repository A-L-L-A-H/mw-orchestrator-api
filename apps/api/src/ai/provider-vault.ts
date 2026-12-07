import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * An encrypted file holding upstream provider keys.
 *
 * ADR 0005 forbids credentials in the database, so the catalog stores only the path to a file
 * this module writes. The file is AES-256-GCM under a key derived from `MW_VAULT_KEY`; the passphrase
 * and the plaintext keys never appear in a log, a response, or a database row.
 *
 * The file layout is a small JSON envelope, so a reader can tell a missing master key from a
 * damaged file without decrypting blindly.
 */
const FORMAT = 'moonwitness-provider-vault';
const VERSION = 1;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** A file is only accepted when the master key is this long, to avoid a trivially guessable key. */
const MIN_MASTER_KEY_LENGTH = 32;

interface VaultEnvelope {
  format: string;
  version: number;
  salt: string;
  nonce: string;
  data: string;
}

/** What the file holds once opened. One entry per provider code. */
export interface ProviderVault {
  readonly entries: Readonly<Record<string, string>>;
}

export class ProviderVaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderVaultError';
  }
}

function masterKey(masterKeyOrPassphrase: string | undefined, salt: Buffer): Buffer {
  if (
    typeof masterKeyOrPassphrase !== 'string' ||
    masterKeyOrPassphrase.length < MIN_MASTER_KEY_LENGTH
  ) {
    throw new ProviderVaultError(
      `MW_VAULT_KEY must be set to at least ${MIN_MASTER_KEY_LENGTH} characters`
    );
  }
  return scryptSync(masterKeyOrPassphrase, salt, KEY_BYTES);
}

function parseEnvelope(raw: string): VaultEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProviderVaultError('The vault file is not readable JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new ProviderVaultError('The vault file is empty.');
  }
  const envelope = parsed as Record<string, unknown>;
  if (envelope.format !== FORMAT || envelope.version !== VERSION) {
    throw new ProviderVaultError('The vault file has an unknown format or version.');
  }
  for (const field of ['salt', 'nonce', 'data']) {
    if (typeof envelope[field] !== 'string' || envelope[field].length === 0) {
      throw new ProviderVaultError(`The vault file has no ${field}.`);
    }
  }
  return {
    format: FORMAT,
    version: VERSION,
    salt: String(envelope.salt),
    nonce: String(envelope.nonce),
    data: String(envelope.data),
  };
}

/** Writes one provider key to a vault file, creating the parent directory when needed. */
export async function writeProviderVault(
  vaultPath: string,
  providerCode: string,
  key: string,
  passphrase: string | undefined
): Promise<void> {
  if (!/^[a-z][a-z0-9_]{1,39}$/u.test(providerCode)) {
    throw new ProviderVaultError('Invalid provider code for the vault.');
  }
  if (key.length === 0) throw new ProviderVaultError('An empty key cannot be stored.');
  if (path.isAbsolute(vaultPath) === false) {
    throw new ProviderVaultError('The vault path must be absolute.');
  }

  let existing: ProviderVault = { entries: {} };
  let exists = true;
  try {
    await readFile(vaultPath);
  } catch (error) {
    // Only a missing file is the normal first write. Never overwrite a vault we cannot open.
    if (!/ENOENT/u.test(error instanceof Error ? error.message : String(error))) throw error;
    exists = false;
  }
  if (exists) existing = await readProviderVault(vaultPath, passphrase);

  const salt = randomBytes(16);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', masterKey(passphrase, salt), nonce);
  const plain = Buffer.from(
    JSON.stringify({ entries: { ...existing.entries, [providerCode]: key } }),
    'utf8'
  );
  const sealed = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const envelope: VaultEnvelope = {
    format: FORMAT,
    version: VERSION,
    salt: salt.toString('base64'),
    nonce: nonce.toString('base64'),
    data: sealed.toString('base64'),
  };

  await mkdir(path.dirname(vaultPath), { recursive: true, mode: 0o700 });
  await writeFile(vaultPath, JSON.stringify(envelope), { mode: 0o600 });
}

/** Opens a vault file, failing closed when the master key is missing or the file was changed. */
export async function readProviderVault(
  vaultPath: string,
  passphrase: string | undefined
): Promise<ProviderVault> {
  let raw: string;
  try {
    raw = await readFile(vaultPath, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ProviderVaultError(`The vault file could not be read: ${detail}`);
  }
  const envelope = parseEnvelope(raw);
  const salt = Buffer.from(envelope.salt, 'base64');
  const nonce = Buffer.from(envelope.nonce, 'base64');
  const sealed = Buffer.from(envelope.data, 'base64');
  if (nonce.length !== NONCE_BYTES || sealed.length <= TAG_BYTES) {
    throw new ProviderVaultError('The vault file is damaged.');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', masterKey(passphrase, salt), nonce);
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
    const plain = Buffer.concat([
      decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)),
      decipher.final(),
    ]);
    const parsed: unknown = JSON.parse(plain.toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || !('entries' in parsed)) {
      throw new ProviderVaultError('The vault file has damaged contents.');
    }
    const entries = (parsed as { entries: unknown }).entries;
    if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) {
      throw new ProviderVaultError('The vault file has damaged contents.');
    }
    const clean: Record<string, string> = {};
    for (const [code, value] of Object.entries(entries)) {
      if (typeof value === 'string') clean[code] = value;
    }
    return { entries: clean };
  } catch (error) {
    if (error instanceof ProviderVaultError) throw error;
    throw new ProviderVaultError('The vault passphrase did not open this file.');
  }
}

/** Reads the one key a provider row names, without exposing the whole vault to the caller. */
export async function readProviderKey(
  vaultPath: string,
  providerCode: string,
  passphrase: string | undefined
): Promise<string | undefined> {
  const vault = await readProviderVault(vaultPath, passphrase);
  const value = vault.entries[providerCode];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
