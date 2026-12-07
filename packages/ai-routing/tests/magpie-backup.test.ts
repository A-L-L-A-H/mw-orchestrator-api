import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  openMagpieBackup,
  MagpieBackupError,
  magpieCredentialScope,
  magpieProviderKeys,
  magpieUsageHistory,
  type MagpieBundle,
} from '../src/magpie-backup.js';

const FIXTURE_DIR = resolve(import.meta.dirname, 'fixtures');

function loadFixture(name: string): string {
  return readFileSync(resolve(FIXTURE_DIR, name), 'utf8');
}

describe('openMagpieBackup', () => {
  it('opens the test fixture with the correct passphrase', () => {
    const raw = loadFixture('test.magpie-backup');
    const bundle = openMagpieBackup(raw, 'fixture-passphrase-123');
    expect(bundle.providers).toBeDefined();
    expect(bundle.providers?.length).toBeGreaterThan(0);
    const p = bundle.providers?.[0];
    expect(p?.id).toBe('acme');
    expect(p?.chat).toContain('api.acme.test');
  });

  it('rejects wrong passphrase with wrong_passphrase kind', () => {
    const raw = loadFixture('test.magpie-backup');
    expect(() => openMagpieBackup(raw, 'wrong')).toThrow(MagpieBackupError);
    try {
      openMagpieBackup(raw, 'wrong');
    } catch (e) {
      expect((e as MagpieBackupError).kind).toBe('wrong_passphrase');
    }
  });

  it('rejects non-backup JSON with not_backup kind', () => {
    expect(() => openMagpieBackup('{"not":"a backup"}', 'x')).toThrow(MagpieBackupError);
    try {
      openMagpieBackup('{"not":"a backup"}', 'x');
    } catch (e) {
      expect((e as MagpieBackupError).kind).toBe('not_backup');
    }
  });

  it('rejects envelope with unsupported version', () => {
    const raw = loadFixture('test.magpie-backup');
    const env = JSON.parse(raw);
    env.version = 99;
    expect(() => openMagpieBackup(JSON.stringify(env), 'fixture-passphrase-123')).toThrow(
      MagpieBackupError
    );
    try {
      openMagpieBackup(JSON.stringify(env), 'fixture-passphrase-123');
    } catch (e) {
      expect((e as MagpieBackupError).kind).toBe('unsupported');
    }
  });
});

describe('magpieCredentialScope', () => {
  it('reports providers:true when whole-bundle keys flag is true', () => {
    const bundle: MagpieBundle = { keys: true };
    expect(magpieCredentialScope(bundle).providers).toBe(true);
  });

  it('reports providers:false when whole-bundle keys flag is false', () => {
    const bundle: MagpieBundle = { keys: false };
    expect(magpieCredentialScope(bundle).providers).toBe(false);
  });

  it('prefers per-part flags when v2 bundle carries them', () => {
    const bundle: MagpieBundle = {
      keys: false,
      providersKeys: true,
      settingsKeys: false,
      libraryKeys: true,
    };
    const scope = magpieCredentialScope(bundle);
    expect(scope.providers).toBe(true);
    expect(scope.settings).toBe(false);
    expect(scope.library).toBe(true);
  });

  it('signIns is true when signIns field is present', () => {
    const bundle: MagpieBundle = { signIns: {} };
    expect(magpieCredentialScope(bundle).signIns).toBe(true);
  });
});

describe('magpieProviderKeys', () => {
  it('collects keys from providers and their keys array', () => {
    const bundle: MagpieBundle = {
      providers: [
        { id: 'a', key: 'k1', keys: [{ key: 'k2' }] },
        { id: 'b', key: 'k3' },
      ],
    };
    expect(magpieProviderKeys(bundle)).toEqual(['k1', 'k2', 'k3']);
  });

  it('ignores empty or missing keys', () => {
    const bundle: MagpieBundle = { providers: [{ id: 'a', key: '', keys: [{}] }] };
    expect(magpieProviderKeys(bundle)).toEqual([]);
  });
});

describe('magpieUsageHistory', () => {
  it('returns empty when usage is absent', () => {
    const bundle: MagpieBundle = {};
    expect(magpieUsageHistory(bundle)).toEqual({ calls: 0, log: '' });
  });

  it('parses gzipped log when present', async () => {
    const { gzipSync } = await import('node:zlib');
    const log = 'a\nb\nc\n';
    const gzipped = gzipSync(log).toString('base64');
    const bundle: MagpieBundle = { usage: { calls: 3, log: gzipped } };
    expect(magpieUsageHistory(bundle)).toEqual({ calls: 3, log });
  });
});
