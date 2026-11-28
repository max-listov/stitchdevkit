import { describe, expect, test } from 'bun:test';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { discoverWorkspacePackages } from '../scripts/package-contract.ts';

const TargetMapSchema = z.union([z.string(), z.record(z.string(), z.string())]);

const ManifestSchema = z.object({
  exports: TargetMapSchema.optional(),
  bin: TargetMapSchema.optional(),
  files: z.array(z.string()).optional(),
});

const root = path.resolve(import.meta.dir, '..');

function asMap(value: z.infer<typeof TargetMapSchema> | undefined, key: string) {
  return typeof value === 'string' ? { [key]: value } : (value ?? {});
}

async function manifests() {
  return Promise.all(
    (await discoverWorkspacePackages(root)).map(async (entry) => ({
      name: entry.metadata.name,
      directory: entry.directory,
      manifest: ManifestSchema.parse(
        JSON.parse(await readFile(path.join(entry.directory, 'package.json'), 'utf8')),
      ),
    })),
  );
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

/**
 * The export map is the whole public surface. A wildcard over code makes every
 * module in a directory public the moment it is written, so consumers can pin
 * to files nobody meant to promise; a target that is not on disk is a subpath
 * that resolves in the manifest and fails at the consumer.
 */
describe('package export map', () => {
  test('no export exposes a directory of source modules through a wildcard', async () => {
    const offenders: string[] = [];
    for (const { name, manifest } of await manifests()) {
      for (const [subpath, target] of Object.entries(asMap(manifest.exports, '.'))) {
        const wildcard = subpath.includes('*') || target.includes('*');
        if (wildcard && /\.[cm]?[jt]sx?$/.test(target))
          offenders.push(`${name} ${subpath}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('every export and bin target exists on disk and is covered by files', async () => {
    const missing: string[] = [];
    const unshipped: string[] = [];
    for (const { name, directory, manifest } of await manifests()) {
      const targets = [
        ...Object.values(asMap(manifest.exports, '.')),
        ...Object.values(asMap(manifest.bin, name)),
      ];
      for (const target of targets) {
        const matches = target.includes('*')
          ? await Array.fromAsync(
              new Bun.Glob(target.replace(/^\.\//, '')).scan({ cwd: directory }),
            )
          : (await exists(path.join(directory, target)))
            ? [target.replace(/^\.\//, '')]
            : [];
        if (matches.length === 0) missing.push(`${name} ${target}`);
        for (const match of matches) {
          const covered = (manifest.files ?? []).some(
            (entry) =>
              match === entry || match.startsWith(`${entry.replace(/\/$/, '')}/`),
          );
          if (!covered) unshipped.push(`${name} ${match}`);
        }
      }
      for (const entry of manifest.files ?? []) {
        if (!(await exists(path.join(directory, entry))))
          missing.push(`${name} files:${entry}`);
      }
    }
    expect({ missing, unshipped }).toEqual({ missing: [], unshipped: [] });
  });
});
