import { describe, expect, test } from 'bun:test';
import { installRelevantBytes } from '../src/engine/install-inputs.ts';

/*
 * Every release moves its own `version`, and a product unit also rewrites its
 * `release` block. Both were hashed into the prepare-cache key, so the key was
 * new on every release and neither the prepare cache nor the dependency proof
 * could ever be reused. The key now reads what an install reads.
 */

const manifest = (fields: Record<string, unknown>) =>
  Buffer.from(`${JSON.stringify(fields, null, 2)}\n`);

const base = {
  name: 'app',
  version: '2026.09.22.1',
  release: { kind: 'patch', audience: 'operator', migration: 'none' },
  dependencies: { zod: '^4.0.0' },
  scripts: { postinstall: 'bun run generate' },
};

describe('the prepare-cache key outlives the release version', () => {
  test('a new version and release block leave the key where it was', () => {
    const next = {
      ...base,
      version: '2026.09.23.1',
      release: { kind: 'minor', audience: 'user', migration: 'none' },
    };
    expect(installRelevantBytes('package.json', manifest(next))).toEqual(
      installRelevantBytes('package.json', manifest(base)),
    );
  });

  test('negative control: a dependency or an install script still moves it', () => {
    const original = installRelevantBytes('package.json', manifest(base));
    expect(
      installRelevantBytes(
        'package.json',
        manifest({ ...base, dependencies: { zod: '^4.1.0' } }),
      ),
    ).not.toEqual(original);
    expect(
      installRelevantBytes(
        'packages/api/package.json',
        manifest({ ...base, scripts: { postinstall: 'true' } }),
      ),
    ).not.toEqual(original);
  });

  test('a lockfile, and a manifest that is not JSON, are hashed as bytes', () => {
    const lock = Buffer.from('{"lockfileVersion":1,"version":"1.0.0"}');
    expect(installRelevantBytes('bun.lock', lock)).toBe(lock);
    const broken = Buffer.from('{ not json');
    expect(installRelevantBytes('package.json', broken)).toBe(broken);
  });
});
