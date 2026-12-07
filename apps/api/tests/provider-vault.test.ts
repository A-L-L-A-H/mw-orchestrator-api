import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ProviderVaultError,
  readProviderKey,
  readProviderVault,
  writeProviderVault,
} from '../src/ai/provider-vault.js';

const MASTER = 'vault-test-master-key-0123456789abc';
const dirs: string[] = [];

function tempVault(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'mw-vault-test-'));
  dirs.push(dir);
  return path.join(dir, 'vault.json');
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('provider vault', () => {
  it('stores and reads a provider key without writing plaintext to disk', async () => {
    const vault = tempVault();
    await writeProviderVault(vault, 'acme', 'sk-secret-value', MASTER);
    await expect(readProviderKey(vault, 'acme', MASTER)).resolves.toBe('sk-secret-value');
    expect(readFileSync(vault, 'utf8')).not.toContain('sk-secret-value');
  });

  it('keeps earlier keys when a second one is written', async () => {
    const vault = tempVault();
    await writeProviderVault(vault, 'alpha', 'key-a', MASTER);
    await writeProviderVault(vault, 'beta', 'key-b', MASTER);
    const opened = await readProviderVault(vault, MASTER);
    expect(opened.entries).toEqual({ alpha: 'key-a', beta: 'key-b' });
  });

  it('fails closed with a wrong master key', async () => {
    const vault = tempVault();
    await writeProviderVault(vault, 'acme', 'key', MASTER);
    await expect(readProviderVault(vault, 'a-different-master-key-0123456789')).rejects.toThrow(
      ProviderVaultError
    );
  });

  it('fails closed when the master key is missing or too short', async () => {
    const vault = tempVault();
    await expect(writeProviderVault(vault, 'acme', 'key', undefined)).rejects.toThrow(
      ProviderVaultError
    );
    await expect(writeProviderVault(vault, 'acme', 'key', 'short')).rejects.toThrow(
      ProviderVaultError
    );
  });

  it('fails closed when the file was changed', async () => {
    const vault = tempVault();
    await writeProviderVault(vault, 'acme', 'key', MASTER);
    const envelope = JSON.parse(readFileSync(vault, 'utf8'));
    envelope.data = Buffer.from('tampered').toString('base64');
    writeFileSync(vault, JSON.stringify(envelope));
    await expect(readProviderVault(vault, MASTER)).rejects.toThrow(ProviderVaultError);
  });

  it('returns undefined for a provider code that is not in the vault', async () => {
    const vault = tempVault();
    await writeProviderVault(vault, 'acme', 'key', MASTER);
    await expect(readProviderKey(vault, 'other', MASTER)).resolves.toBeUndefined();
  });
});
